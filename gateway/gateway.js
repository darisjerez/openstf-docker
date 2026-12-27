// Device gateway: streams each phone's screen as H.264 and injects
// touch/keys/text, using scrcpy's server on the device. One scrcpy session per
// device (a higher profile replaces a lower one), shared by every browser
// watching it.
const express = require('express')
const fs = require('fs')
const os = require('os')
const http = require('http')
const net = require('net')
const path = require('path')
const crypto = require('crypto')
const { execFile, spawn } = require('child_process')
const { WebSocketServer } = require('ws')

const PORT = parseInt(process.env.GATEWAY_PORT || '9110', 10)
// Control has no auth yet, so only listen on localhost unless told otherwise.
// Comma-separated; add the docker bridge (172.17.0.1) so the nginx container
// can proxy /gateway/ — that address is not reachable from the LAN.
const BIND = (process.env.GATEWAY_BIND || '127.0.0.1').split(',').map(s => s.trim()).filter(Boolean)
// Explicit -H so adb never auto-starts a USB-less server in this container.
const ADB_HOST = process.env.ADB_HOST || '127.0.0.1'
const ADB_GLOBAL_ARGS = ['-H', ADB_HOST, '-P', process.env.ADB_PORT || '5037']

const SCRCPY_VERSION = '5.2' // must match the jar in vendor/ exactly
const SERVER_JAR = path.join(__dirname, 'vendor', `scrcpy-server-v${SCRCPY_VERSION}`)
const IDLE_STOP_MS = 15000 // keep a session warm briefly after the last viewer leaves
const SERIAL_RE = /^[A-Za-z0-9._:-]+$/
const APK_MAX_BYTES = 1 << 30
const INSTALL_PARALLEL = 4 // phones installing at once (all share one USB bus)

const PROFILES = {
  full: { max_size: 1280, video_bit_rate: 4000000, max_fps: 60 },
  thumb: { max_size: 480, video_bit_rate: 600000, max_fps: 15 },
}

// Browser-bound binary messages: first byte is the type.
const OUT_SESSION = 1 // u32 width, u32 height
const OUT_CONFIG = 2  // H.264 SPS/PPS (Annex B)
const OUT_FRAME = 3   // u8 keyFrame, u64 pts, payload

// scrcpy control message types (server/.../control/ControlMessage.java, v5.2)
const CTL = {
  KEYCODE: 0, TEXT: 1, TOUCH: 2, SCROLL: 3, BACK_OR_SCREEN_ON: 4,
  EXPAND_NOTIFICATIONS: 5, EXPAND_SETTINGS: 6, COLLAPSE_PANELS: 7,
  SET_CLIPBOARD: 9, SET_DISPLAY_POWER: 10, ROTATE: 11, RESET_VIDEO: 17,
}
const INJECT_TEXT_MAX = 300

function adb(args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile('adb', [...ADB_GLOBAL_ARGS, ...args], { timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err && err.killed) return reject(new Error(`timed out after ${Math.round(timeout / 1000)} s`))
      if (err) return reject(new Error((stderr || err.message).trim()))
      resolve(stdout.trim())
    })
  })
}

// `adb devices -l` mangles models (SM-S260DL → SM_S260DL), so read the real
// ro.product.model once per phone — the same "Model (Serial)" naming the
// wall and healer use.
const models = new Map()

async function listDevices() {
  const out = await adb(['devices', '-l'])
  const devices = out.split('\n').slice(1).map(line => {
    const [serial, state] = line.trim().split(/\s+/)
    return serial ? { serial, state } : null
  }).filter(Boolean)
  await Promise.all(devices.filter(d => d.state === 'device' && !models.has(d.serial)).map(async d => {
    const model = await adb(['-s', d.serial, 'shell', 'getprop', 'ro.product.model'], 5000).catch(() => '')
    if (model) models.set(d.serial, model)
  }))
  return devices.map(d => ({ ...d, model: models.get(d.serial) || null }))
}

// Sessions run with cleanup=false, so the server never deletes its jar and
// never spawns scrcpy's CleanUp helper (on Android 7 those helpers got stuck
// and piled up — 68 of them, ~49 MB each, on one LG). We change no settings
// that CleanUp would restore. Push once per phone; re-push after a failure.
const DEVICE_JAR = `/data/local/tmp/fg-scrcpy-${SCRCPY_VERSION}.jar`
const pushedJars = new Set()

async function pushServer(serial) {
  if (!pushedJars.has(serial)) {
    await adb(['-s', serial, 'push', SERVER_JAR, DEVICE_JAR], 60000)
    pushedJars.add(serial)
  }
  return DEVICE_JAR
}

// Kill scrcpy processes whose parent is gone (left behind by crashes or by
// older gateway versions). Only orphans: a live session has an adb shell parent.
const KILL_ORPHANS = 'for d in /proc/[0-9]*; do grep -q com.genymobile.scrcpy $d/cmdline 2>/dev/null || continue; ' +
  'read -r a b c pp r < $d/stat; [ "$pp" = 1 ] && kill ${d#/proc/}; done'

function killOrphanServers(serial) {
  return adb(['-s', serial, 'shell', KILL_ORPHANS], 30000).catch(() => {})
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

function openSocket(port) {
  return new Promise((resolve, reject) => {
    // `adb forward` listens on the adb server's machine: the Windows host
    // under Docker Desktop (adb runs with -a so it is reachable from here).
    const sock = net.connect(port, ADB_HOST)
    sock.once('connect', () => resolve(sock))
    sock.once('error', reject)
  })
}

// With a forward tunnel, adb accepts the TCP connection even before the
// device listens; the server's dummy byte is what proves it is really up.
async function connectFirstSocket(port) {
  for (let i = 0; i < 100; i++) {
    const sock = await openSocket(port).catch(() => null)
    if (sock) {
      const first = await new Promise(resolve => {
        sock.once('data', chunk => resolve(chunk))
        sock.once('close', () => resolve(null))
        sock.once('error', () => resolve(null))
      })
      if (first) return { sock, first }
      sock.destroy()
    }
    await sleep(100)
  }
  throw new Error('scrcpy server did not start')
}

// ── Control message serialization ──

function msgKeycode(action, keycode, metaState = 0, repeat = 0) {
  const b = Buffer.alloc(14)
  b[0] = CTL.KEYCODE
  b[1] = action
  b.writeInt32BE(keycode, 2)
  b.writeInt32BE(repeat, 6)
  b.writeInt32BE(metaState, 10)
  return b
}

function msgText(text) {
  const t = Buffer.from(text, 'utf8')
  const b = Buffer.alloc(5 + t.length)
  b[0] = CTL.TEXT
  b.writeUInt32BE(t.length, 1)
  t.copy(b, 5)
  return b
}

function writePosition(b, offset, x, y, w, h) {
  b.writeInt32BE(x, offset)
  b.writeInt32BE(y, offset + 4)
  b.writeUInt16BE(w, offset + 8)
  b.writeUInt16BE(h, offset + 10)
}

function msgTouch(action, pointerId, x, y, w, h, pressure) {
  const b = Buffer.alloc(32)
  b[0] = CTL.TOUCH
  b[1] = action
  b.writeBigInt64BE(BigInt(pointerId), 2)
  writePosition(b, 10, x, y, w, h)
  b.writeUInt16BE(pressure >= 1 ? 0xffff : Math.round(Math.max(0, pressure) * 0x10000), 22)
  b.writeInt32BE(0, 24) // action button
  b.writeInt32BE(0, 28) // buttons
  return b
}

function i16FixedPoint(v) { // v in [-1, 1]
  return Math.max(-0x8000, Math.min(0x7fff, Math.round(v * 0x8000)))
}

function msgScroll(x, y, w, h, hScroll, vScroll) {
  const b = Buffer.alloc(21)
  b[0] = CTL.SCROLL
  writePosition(b, 1, x, y, w, h)
  // the server multiplies by 16, so the wire range [-1, 1] means [-16, 16]
  b.writeInt16BE(i16FixedPoint(hScroll / 16), 13)
  b.writeInt16BE(i16FixedPoint(vScroll / 16), 15)
  b.writeInt32BE(0, 17)
  return b
}

let clipboardSeq = 1n
function msgSetClipboard(text, paste) {
  const t = Buffer.from(text, 'utf8')
  const b = Buffer.alloc(14 + t.length)
  b[0] = CTL.SET_CLIPBOARD
  b.writeBigUInt64BE(clipboardSeq++, 1)
  b[9] = paste ? 1 : 0
  b.writeUInt32BE(t.length, 10)
  t.copy(b, 14)
  return b
}

const AKEY = { ACTION_DOWN: 0, ACTION_UP: 1, ENTER: 66 }

// ── Sessions ──

// Some phones' hardware encoders crash (e.g. Exynos on the SM-S260DL). After
// two starts in a row die before any video, switch that phone to its
// software H.264 encoder for the rest of the gateway's life.
const startFailures = new Map()   // serial → consecutive starts without video
const softwareEncoders = new Map() // serial → encoder name

function scrcpyServerArgs(serial, jar, extra) {
  return [...ADB_GLOBAL_ARGS, '-s', serial, 'shell',
    `CLASSPATH=${jar}`, 'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_VERSION, ...extra]
}

async function findSoftwareEncoder(serial) {
  const jar = await pushServer(serial)
  const out = await new Promise(resolve => {
    execFile('adb', scrcpyServerArgs(serial, jar, ['list_encoders=true', 'log_level=info']), { timeout: 20000 },
      (err, stdout, stderr) => resolve(`${stdout}\n${stderr}`))
  })
  const names = [...out.matchAll(/--video-codec=h264 --video-encoder=(\S+)/g)].map(m => m[1])
  return names.find(n => /google|c2\.android/i.test(n)) || null
}

async function noteStartFailure(serial) {
  const n = (startFailures.get(serial) || 0) + 1
  startFailures.set(serial, n)
  console.log(`[${serial}] session ended before any video (${n} in a row)`)
  if (n < 2 || softwareEncoders.has(serial)) return
  const name = await findSoftwareEncoder(serial).catch(err => { console.error(`[${serial}] encoder lookup failed:`, err.message); return null })
  if (name) {
    softwareEncoders.set(serial, name)
    console.log(`[${serial}] hardware encoder keeps failing — switching to ${name}`)
  } else {
    console.log(`[${serial}] no software H.264 encoder found`)
  }
}

class Session {
  constructor(serial, profile) {
    this.serial = serial
    this.profile = profile
    this.key = `${serial}:${profile}`
    this.gotVideo = false
    this.upgrading = false
    this.clients = new Set()
    this.width = 0
    this.height = 0
    this.config = null
    this.deviceName = null
    this.stopped = false
    this.idleTimer = null
    this.lastReset = 0
  }

  log(...args) { console.log(`[${this.key}]`, ...args) }

  async start() {
    const jar = await pushServer(this.serial)
    const scid = crypto.randomInt(0, 0x7fffffff).toString(16).padStart(8, '0')
    this.localPort = parseInt(await adb(['-s', this.serial, 'forward', 'tcp:0', `localabstract:scrcpy_${scid}`]), 10)
    const p = PROFILES[this.profile]
    const encoder = softwareEncoders.get(this.serial)
    this.proc = spawn('adb', scrcpyServerArgs(this.serial, jar, [
      // Keep this short: app_process on some Samsung builds (SM-S260DL,
      // Android 9) dies with "stack corruption detected" once the command
      // reaches ~18 words / ~300 chars. Only non-default options go here;
      // control, cleanup, h264 and the send_* metadata are scrcpy defaults.
      `scid=${scid}`, 'log_level=info', 'tunnel_forward=true', 'audio=false', 'cleanup=false',
      `max_size=${p.max_size}`, `video_bit_rate=${p.video_bit_rate}`, `max_fps=${p.max_fps}`,
      ...(encoder ? [`video_encoder=${encoder}`] : [])]))
    const logLines = data => data.toString().split('\n').filter(l => l.trim()).forEach(l => this.log('device:', l.trim()))
    this.proc.stdout.on('data', logLines)
    this.proc.stderr.on('data', logLines)
    this.proc.on('exit', code => this.stop(`scrcpy server exited (${code})`))

    const { sock, first } = await connectFirstSocket(this.localPort)
    this.video = sock
    this.control = await openSocket(this.localPort)
    this.control.on('data', () => {}) // device messages (clipboard) are disabled; drain anyway
    this.control.on('error', () => {})
    this.video.on('error', () => {})
    this.video.on('close', () => this.stop('video socket closed'))
    this.startParser(first)
    this.log('started on tcp:' + this.localPort)
  }

  // Video socket layout (v5.2): dummy byte, 64-byte device name, u32 codec id,
  // then 12-byte headers. MSB set → session packet (u32 flags, u32 w, u32 h);
  // otherwise media packet (u64 pts+flags, u32 size) followed by the payload.
  startParser(first) {
    let chunks = [first]
    let buffered = first.length
    let stage = 'dummy'
    let need = 1
    let header = null

    const take = n => {
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered)
      const out = all.subarray(0, n)
      const rest = all.subarray(n)
      chunks = rest.length ? [rest] : []
      buffered = rest.length
      return out
    }

    const pump = () => {
      while (buffered >= need) {
        const data = take(need)
        if (stage === 'dummy') { stage = 'name'; need = 64; continue }
        if (stage === 'name') {
          this.deviceName = data.toString('utf8').replace(/\0.*$/s, '')
          stage = 'codec'; need = 4; continue
        }
        if (stage === 'codec') {
          if (data.readUInt32BE(0) !== 0x68323634) return this.stop('unexpected codec')
          stage = 'header'; need = 12; continue
        }
        if (stage === 'header') {
          if (data[0] & 0x80) {
            this.width = data.readUInt32BE(4)
            this.height = data.readUInt32BE(8)
            this.config = null
            const msg = Buffer.alloc(9)
            msg[0] = OUT_SESSION
            msg.writeUInt32BE(this.width, 1)
            msg.writeUInt32BE(this.height, 5)
            this.broadcast(msg)
            continue
          }
          header = { ptsFlags: data.readBigUInt64BE(0), size: data.readUInt32BE(8) }
          stage = 'payload'; need = header.size; continue
        }
        if (stage === 'payload') {
          this.onPacket(header.ptsFlags, data)
          stage = 'header'; need = 12
        }
      }
    }

    this.video.on('data', chunk => {
      chunks.push(chunk)
      buffered += chunk.length
      pump()
    })
    pump()
  }

  onPacket(ptsFlags, payload) {
    const isConfig = (ptsFlags >> 62n) & 1n
    if (isConfig) {
      this.config = Buffer.from(payload)
      this.broadcast(Buffer.concat([Buffer.from([OUT_CONFIG]), this.config]))
      return
    }
    const keyFrame = (ptsFlags >> 61n) & 1n
    if (!this.gotVideo) {
      this.gotVideo = true
      startFailures.delete(this.serial)
    }
    const pts = ptsFlags & ((1n << 61n) - 1n)
    const head = Buffer.alloc(10)
    head[0] = OUT_FRAME
    head[1] = keyFrame ? 1 : 0
    head.writeBigUInt64BE(pts, 2)
    const msg = Buffer.concat([head, payload])
    for (const ws of this.clients) {
      if (ws.readyState !== ws.OPEN) continue
      // A viewer that can't keep up skips frames until the next key frame
      // instead of building a backlog (that backlog is what feels like lag).
      if (ws.bufferedAmount > 1 << 20) {
        ws.needKey = true
        continue
      }
      if (ws.needKey && !keyFrame) {
        // Ask for the key frame once the viewer can take it (asking while
        // congested only adds a big frame to the backlog). Limited to 1/s.
        this.requestKeyFrame()
        continue
      }
      ws.needKey = false
      ws.send(msg)
    }
  }

  broadcast(msg) {
    for (const ws of this.clients) if (ws.readyState === ws.OPEN) ws.send(msg)
  }

  requestKeyFrame() {
    const now = Date.now()
    if (now - this.lastReset < 1000) return
    this.lastReset = now
    this.send(Buffer.from([CTL.RESET_VIDEO]))
  }

  send(buf) {
    if (this.control && !this.control.destroyed) this.control.write(buf)
  }

  addClient(ws) {
    clearTimeout(this.idleTimer)
    this.clients.add(ws)
    ws.needKey = true
    ws.send(JSON.stringify({ type: 'meta', serial: this.serial, deviceName: this.deviceName, profile: this.profile }))
    if (this.width) {
      const msg = Buffer.alloc(9)
      msg[0] = OUT_SESSION
      msg.writeUInt32BE(this.width, 1)
      msg.writeUInt32BE(this.height, 5)
      ws.send(msg)
    }
    if (this.config) ws.send(Buffer.concat([Buffer.from([OUT_CONFIG]), this.config]))
    this.lastReset = 0
    this.requestKeyFrame()
  }

  removeClient(ws) {
    this.clients.delete(ws)
    if (this.clients.size === 0) {
      this.idleTimer = setTimeout(() => this.stop('idle'), IDLE_STOP_MS)
    }
  }

  // Browser → device, as JSON. Coordinates are in video pixels and must
  // carry the current video size, or the server drops the event.
  handleInput(m) {
    const w = this.width
    const h = this.height
    if (!w) return
    switch (m.t) {
      case 'touch': {
        const action = { down: 0, up: 1, move: 2, cancel: 3 }[m.a]
        if (action === undefined) return
        const id = Number.isInteger(m.id) && m.id >= 0 ? m.id : 0
        this.send(msgTouch(action, id, clampInt(m.x, 0, w - 1), clampInt(m.y, 0, h - 1), w, h, action === 1 ? 0 : 1))
        break
      }
      case 'scroll':
        this.send(msgScroll(clampInt(m.x, 0, w - 1), clampInt(m.y, 0, h - 1), w, h, clampNum(m.dx, -16, 16), clampNum(m.dy, -16, 16)))
        break
      case 'key': {
        const code = clampInt(m.code, 0, 400)
        const meta = clampInt(m.meta || 0, 0, 0x7fffffff)
        this.send(msgKeycode(AKEY.ACTION_DOWN, code, meta))
        this.send(msgKeycode(AKEY.ACTION_UP, code, meta))
        break
      }
      case 'text':
        if (typeof m.s === 'string' && m.s) this.sendText(m.s.slice(0, 5000))
        break
      case 'paste':
        if (typeof m.s === 'string') this.send(msgSetClipboard(m.s.slice(0, 100000), true))
        break
      case 'back':
        this.send(Buffer.from([CTL.BACK_OR_SCREEN_ON, AKEY.ACTION_DOWN]))
        this.send(Buffer.from([CTL.BACK_OR_SCREEN_ON, AKEY.ACTION_UP]))
        break
      case 'cmd': {
        // Key frame requests share the 1/s limit: each one restarts the
        // phone's encoder for every viewer, and a lagging viewer asks often.
        if (m.c === 'keyframe') {
          this.requestKeyFrame()
          break
        }
        const type = { notifications: CTL.EXPAND_NOTIFICATIONS, settings: CTL.EXPAND_SETTINGS,
          collapse: CTL.COLLAPSE_PANELS, rotate: CTL.ROTATE }[m.c]
        if (type !== undefined) this.send(Buffer.from([type]))
        break
      }
    }
  }

  // The server types text through the virtual keyboard map, which only knows
  // plain ASCII; anything else (é, ñ, emoji) goes through clipboard + paste.
  sendText(s) {
    const parts = s.split('\n')
    parts.forEach((part, i) => {
      if (part) {
        if (/^[\x20-\x7e]*$/.test(part)) {
          for (let o = 0; o < part.length; o += INJECT_TEXT_MAX) this.send(msgText(part.slice(o, o + INJECT_TEXT_MAX)))
        } else {
          this.send(msgSetClipboard(part, true))
        }
      }
      if (i < parts.length - 1) {
        this.send(msgKeycode(AKEY.ACTION_DOWN, AKEY.ENTER))
        this.send(msgKeycode(AKEY.ACTION_UP, AKEY.ENTER))
      }
    })
  }

  stop(reason) {
    if (this.stopped) return
    this.stopped = true
    this.log('stopping:', reason)
    clearTimeout(this.idleTimer)
    if (sessions.get(this.serial) === this) sessions.delete(this.serial)
    if (!this.gotVideo && !this.upgrading) {
      pushedJars.delete(this.serial) // in case the jar is missing or damaged
      killOrphanServers(this.serial)
      noteStartFailure(this.serial)
    }
    if (this.video) this.video.destroy()
    if (this.control) this.control.destroy()
    if (this.proc && this.proc.exitCode === null) this.proc.kill()
    if (this.localPort) adb(['-s', this.serial, 'forward', '--remove', `tcp:${this.localPort}`]).catch(() => {})
    for (const ws of this.clients) ws.close(1011, reason.slice(0, 100))
    this.clients.clear()
  }
}

function clampInt(v, min, max) {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min
}

function clampNum(v, min, max) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : 0
}

// One scrcpy session per phone: cheap phones allow only one hardware encoder
// at a time. Viewers asking for a lower profile join whatever is running; a
// higher profile upgrades the session and the existing viewers reconnect to it.
const PROFILE_RANK = { thumb: 0, full: 1 }
const sessions = new Map() // serial → Session
const starting = new Map() // serial → Promise<Session>

async function getSession(serial, profile) {
  for (;;) {
    const pending = starting.get(serial)
    if (pending) {
      await pending.catch(() => {})
      continue
    }
    const existing = sessions.get(serial)
    if (existing && PROFILE_RANK[existing.profile] >= PROFILE_RANK[profile]) return existing
    if (existing) {
      existing.upgrading = true
      existing.stop(`upgrading to ${profile}`)
      await sleep(500) // let the device release its encoder
      continue
    }
    break
  }
  const s = new Session(serial, profile)
  const p = s.start().then(() => {
    sessions.set(serial, s)
    return s
  }).catch(err => {
    s.stop('start failed: ' + err.message)
    throw err
  }).finally(() => starting.delete(serial))
  starting.set(serial, p)
  return p
}

// ── HTTP + WebSocket ──

const app = express()
app.use(express.static(path.join(__dirname, 'public')))

app.get('/healthz', (req, res) => res.json({ ok: true, sessions: [...sessions.keys()] }))

app.get('/api/devices', async (req, res) => {
  try {
    res.json(await listDevices())
  } catch (err) {
    res.status(502).json({ error: err.message })
  }
})

// Upload an APK once and install it on one or more phones:
//   POST /api/install?serial=A&serial=B   (body: the .apk file)
// Answers one JSON line per phone as each finishes, so the page can show
// progress across a whole farm. `pm install` without --user installs for
// every Android user on the phone.
app.post('/api/install', async (req, res) => {
  const serials = [...new Set(new URL(req.url, 'http://localhost').searchParams.getAll('serial'))]
  if (!serials.length || !serials.every(s => SERIAL_RE.test(s))) return res.status(400).json({ error: 'bad serial' })
  if (Number(req.headers['content-length'] || 0) > APK_MAX_BYTES) return res.status(413).json({ error: 'file too large (max 1 GB)' })
  const file = path.join(os.tmpdir(), `upload-${crypto.randomUUID()}.apk`)
  try {
    await receiveApk(req, file)
  } catch (err) {
    fs.rm(file, { force: true }, () => {})
    return res.status(err.status || 400).json({ error: err.message })
  }
  console.log(`installing ${(fs.statSync(file).size / 1e6).toFixed(1)} MB APK on ${serials.length} phone(s)`)
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
  const queue = [...serials]
  const worker = async () => {
    for (let serial; (serial = queue.shift());) {
      try {
        await adb(['-s', serial, 'install', '-r', file], 10 * 60000)
        res.write(JSON.stringify({ serial, ok: true }) + '\n')
      } catch (err) {
        console.error(`[${serial}] install failed:`, err.message)
        res.write(JSON.stringify({ serial, ok: false, error: installError(err.message) }) + '\n')
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(INSTALL_PARALLEL, serials.length) }, worker))
  fs.rm(file, { force: true }, () => {})
  res.end()
})

// The useful part of adb's output: "Failure [INSTALL_FAILED_…: …]", or the
// first exception message of a stack trace ("…IOException: not enough space").
function installError(output) {
  const failure = output.match(/Failure \[([^\]]+)\]/)
  if (failure) return failure[1]
  if (output.startsWith('timed out')) return output + ' (the phone may be busy with another install)'
  const exception = output.match(/^[\w.$]+(?:Exception|Error): (.+)$/m)
  if (exception) return exception[1].replace(/^[\w.$]+(?:Exception|Error): /, '')
  return output.split('\n').find(l => l.trim() && !/^adb: failed to install/.test(l)) || output
}

// Saves the request body to `file`; rejects anything that isn't a zip (APK).
function receiveApk(req, file) {
  return new Promise((resolve, reject) => {
    const fail = (message, status = 400) => reject(Object.assign(new Error(message), { status }))
    let size = 0
    let head = Buffer.alloc(0)
    const out = fs.createWriteStream(file)
    req.on('data', chunk => {
      size += chunk.length
      if (head.length < 4) head = Buffer.concat([head, chunk.subarray(0, 4)])
      if (size > APK_MAX_BYTES) { req.unpipe(out); out.destroy(); req.destroy(); fail('file too large (max 1 GB)', 413) }
    })
    req.on('aborted', () => { out.destroy(); fail('upload interrupted') })
    out.on('error', err => fail(err.message, 500))
    out.on('finish', () => {
      if (!size) return fail('empty upload')
      if (head.toString('latin1', 0, 4) !== 'PK\x03\x04') return fail('not an APK file')
      resolve()
    })
    req.pipe(out)
  })
}

const wss = new WebSocketServer({ noServer: true })

function onUpgrade(req, socket, head) {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/ws') return wss.handleUpgrade(req, socket, head, ws => onViewer(ws, url.searchParams))
  if (url.pathname === '/mux') return wss.handleUpgrade(req, socket, head, onMux)
  socket.destroy()
}

// Finds (or starts) the session for a viewer and adds the viewer to it.
// Returns the session, or null after closing the viewer with the reason.
async function attachViewer(viewer, serial, profileParam) {
  const profile = PROFILES[profileParam] ? profileParam : 'full'
  if (!SERIAL_RE.test(serial)) return viewer.close(1008, 'bad serial'), null
  let session
  try {
    const devices = await listDevices()
    const dev = devices.find(d => d.serial === serial)
    if (!dev || dev.state !== 'device') return viewer.close(1011, 'device not online'), null
    session = await getSession(serial, profile)
  } catch (err) {
    console.error(`[${serial}] start failed:`, err.message)
    return viewer.close(1011, 'start failed'), null
  }
  if (viewer.readyState !== viewer.OPEN) return null
  session.addClient(viewer)
  return session
}

// One WebSocket per phone stream (/ws?serial=&profile=).
async function onViewer(ws, params) {
  const session = await attachViewer(ws, params.get('serial') || '', params.get('profile'))
  if (!session) return
  ws.on('message', (data, isBinary) => {
    if (isBinary) return
    try { session.handleInput(JSON.parse(data)) } catch {}
  })
  ws.on('close', () => session.removeClient(ws))
}

// Many phone streams over one WebSocket (/mux). Browsers open WebSockets to
// one host one at a time, so 28 wall tiles with their own sockets took ~12 s
// to connect over a 140 ms link; over one socket they all start at once.
//   client → server (text): {op:'sub', id, serial, profile} | {op:'unsub', id}
//                           | {op:'in', id, msg: <input message, see handleInput>}
//   server → client: binary = u16 id + the /ws binary message;
//                    text = the /ws text message as JSON plus `id`, or
//                    {id, type:'closed', code, reason} when a stream ends.
// Each stream looks like one /ws viewer to its Session.
const MUX_BACKLOG = 4 << 20 // shared by every stream on the socket

class MuxStream {
  constructor(ws, id) {
    this.ws = ws
    this.id = id
    this.header = Buffer.from([id >> 8, id & 0xff])
    this.OPEN = 1
    this.readyState = 1
    this.session = null
  }

  get bufferedAmount() {
    // Session skips a viewer above 1 MB; the socket carries every stream.
    return this.ws.bufferedAmount > MUX_BACKLOG ? Infinity : 0
  }

  send(data) {
    if (this.readyState !== 1 || this.ws.readyState !== this.ws.OPEN) return
    if (typeof data === 'string') this.ws.send(JSON.stringify({ ...JSON.parse(data), id: this.id }))
    else this.ws.send(Buffer.concat([this.header, data]))
  }

  // Called by Session.stop and attachViewer: tell the client, forget it.
  close(code, reason) {
    if (this.readyState !== 1) return
    this.readyState = 3
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify({ id: this.id, type: 'closed', code, reason }))
  }

  end() {
    this.readyState = 3
    if (this.session) this.session.removeClient(this)
  }
}

function onMux(ws) {
  const streams = new Map() // id → MuxStream
  ws.on('message', async (data, isBinary) => {
    if (isBinary) return
    let m
    try { m = JSON.parse(data) } catch { return }
    const id = Number(m.id)
    if (!Number.isInteger(id) || id < 0 || id > 0xffff) return
    if (m.op === 'sub') {
      if (streams.has(id)) streams.get(id).end()
      const stream = new MuxStream(ws, id)
      streams.set(id, stream)
      stream.session = await attachViewer(stream, String(m.serial || ''), m.profile)
      // Unsubscribed (or socket closed) while the session was starting
      if (stream.session && stream.readyState !== 1) stream.session.removeClient(stream)
    } else if (m.op === 'unsub') {
      const stream = streams.get(id)
      if (stream) stream.end()
      streams.delete(id)
    } else if (m.op === 'in') {
      const stream = streams.get(id)
      if (stream && stream.session && stream.readyState === 1 && m.msg) {
        try { stream.session.handleInput(m.msg) } catch {}
      }
    }
  })
  ws.on('close', () => {
    for (const stream of streams.values()) stream.end()
    streams.clear()
  })
}

// Tunnels left by a previous run (crash, restart) are dead weight in adb.
async function removeStaleForwards() {
  const out = await adb(['forward', '--list']).catch(() => '')
  for (const line of out.split('\n')) {
    const [serial, local, remote] = line.trim().split(/\s+/)
    if (remote && remote.startsWith('localabstract:scrcpy_')) {
      await adb(['-s', serial, 'forward', '--remove', local]).catch(() => {})
    }
  }
}
removeStaleForwards()
listDevices().then(list => list.filter(d => d.state === 'device').forEach(d => killOrphanServers(d.serial))).catch(() => {})

for (const addr of BIND) {
  const server = http.createServer(app)
  server.on('upgrade', onUpgrade)
  server.listen(PORT, addr, () => console.log(`Device gateway listening on ${addr}:${PORT}`))
}
