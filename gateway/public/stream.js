// Shared client for one gateway screen stream: WebCodecs H.264 decoder
// drawing into a canvas. Used by the control viewer (full quality) and the
// wall tiles (thumb quality). Needs a secure context (HTTPS or localhost).
//
// All streams on a page share one WebSocket (/mux, see gateway.js): browsers
// open WebSockets to a host one at a time, so one socket per tile made a
// 28-phone wall fill in over ~12 s on a remote link.
//
//   const s = new GatewayStream({ serial, profile: 'thumb', canvas, onState })
//   s.send({ t: 'touch', ... })   // control messages, see gateway.js handleInput
//   s.pause() / s.resume()        // stop/restart the video, keeping the last frame
//   s.close()
//
// onState(state, detail): 'connecting' | 'live' | 'reconnecting' | 'paused'

(function () {
  // "avc1.PPCCLL" from the SPS NAL unit (type 7) inside the Annex B config.
  function codecString(annexB) {
    for (let i = 0; i + 4 < annexB.length; i++) {
      if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1 && (annexB[i + 3] & 0x1f) === 7) {
        const hex = b => b.toString(16).padStart(2, '0')
        return 'avc1.' + hex(annexB[i + 4]) + hex(annexB[i + 5]) + hex(annexB[i + 6])
      }
    }
    return 'avc1.42e01f'
  }

  // Directory this script was served from, e.g. "/gateway/" behind nginx or
  // "/" when the gateway is opened directly.
  const scriptBase = (document.currentScript && new URL(document.currentScript.src).pathname.replace(/[^/]*$/, '')) || '/'

  // The page's one socket to the gateway, carrying every stream (by id).
  class Mux {
    constructor(base) {
      this.base = base
      this.streams = new Map() // id → GatewayStream
      this.nextId = 1
      this.connect()
    }

    connect() {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
      this.ws = new WebSocket(`${proto}//${location.host}${this.base}mux`)
      this.ws.binaryType = 'arraybuffer'
      this.ws.onopen = () => { for (const st of this.streams.values()) this.subscribe(st) }
      this.ws.onmessage = e => {
        if (typeof e.data === 'string') {
          let m
          try { m = JSON.parse(e.data) } catch { return }
          const st = this.streams.get(m.id)
          if (st && m.type === 'closed') st.onRemoteClose(m.reason)
          return
        }
        const id = new DataView(e.data).getUint16(0)
        const st = this.streams.get(id)
        if (st) st.onBinary(e.data.slice(2))
      }
      // Every stream is subscribed again once the socket is back (onopen)
      this.ws.onclose = () => {
        for (const st of this.streams.values()) {
          clearTimeout(st.retry)
          st.live = false
          st.onState('reconnecting', 'connection lost')
        }
        setTimeout(() => this.connect(), 2000)
      }
    }

    add(st) {
      while (this.streams.has(this.nextId)) this.nextId = this.nextId % 0xffff + 1
      st.id = this.nextId
      this.nextId = this.nextId % 0xffff + 1
      this.streams.set(st.id, st)
      this.subscribe(st)
    }

    subscribe(st) {
      st.reset()
      this.raw({ op: 'sub', id: st.id, serial: st.serial, profile: st.profile })
    }

    remove(st) {
      this.streams.delete(st.id)
      this.raw({ op: 'unsub', id: st.id })
    }

    input(st, msg) {
      this.raw({ op: 'in', id: st.id, msg })
    }

    raw(obj) {
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj))
    }
  }

  const muxes = {} // base → Mux
  function muxFor(base) {
    return muxes[base] || (muxes[base] = new Mux(base))
  }

  class GatewayStream {
    static supported() {
      return 'VideoDecoder' in window && window.isSecureContext
    }

    constructor({ serial, profile = 'full', canvas, onState, base = scriptBase, paused = false }) {
      this.serial = serial
      this.profile = profile
      this.canvas = canvas
      this.ctx = canvas.getContext('2d')
      this.onState = onState || (() => {})
      this.base = base
      this.closed = false
      this.live = false
      this.videoW = 0
      this.videoH = 0
      this.config = null
      this.needKey = true
      this.framesShown = 0
      this.framesDropped = 0
      this.paused = paused
      this.mux = muxFor(this.base)
      if (!paused) this.mux.add(this)
    }

    send(obj) {
      this.mux.input(this, obj)
    }

    // A new subscription: wait for its session, config and first key frame
    reset() {
      this.config = null
      this.live = false
      this.needKey = true
      this.onState('connecting')
    }

    // The gateway ended this stream (session upgraded or stopped, phone
    // gone) or the socket dropped: subscribe again shortly.
    onRemoteClose(reason) {
      if (this.closed || this.paused) return
      this.live = false
      this.onState('reconnecting', reason)
      clearTimeout(this.retry)
      this.retry = setTimeout(() => {
        if (!this.closed && this.mux.streams.get(this.id) === this) this.mux.subscribe(this)
      }, 2000)
    }

    setupDecoder() {
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
      this.decoder = new VideoDecoder({
        output: frame => {
          if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
            this.canvas.width = frame.displayWidth
            this.canvas.height = frame.displayHeight
          }
          this.ctx.drawImage(frame, 0, 0)
          frame.close()
          this.framesShown++
          if (!this.live) {
            this.live = true
            this.onState('live')
          }
        },
        error: err => {
          console.error(this.serial, 'decoder error', err)
          if (this.closed) return
          this.setupDecoder()
          this.send({ t: 'cmd', c: 'keyframe' })
        },
      })
      this.decoder.configure({ codec: codecString(this.config), optimizeForLatency: true })
      this.needKey = true
    }

    onBinary(buf) {
      const view = new DataView(buf)
      const type = view.getUint8(0)
      if (type === 1) {
        this.videoW = view.getUint32(1)
        this.videoH = view.getUint32(5)
        this.needKey = true
      } else if (type === 2) {
        this.config = new Uint8Array(buf, 1).slice()
        this.setupDecoder()
      } else if (type === 3) {
        if (!this.decoder || this.decoder.state !== 'configured') return
        const isKey = view.getUint8(1) === 1
        // Too far behind: drop until the next key frame rather than queueing.
        if (this.decoder.decodeQueueSize > 3 && !isKey) {
          this.framesDropped++
          // Ask once per gap, not once per dropped frame
          if (!this.needKey) this.send({ t: 'cmd', c: 'keyframe' })
          this.needKey = true
          return
        }
        if (this.needKey && !isKey) return
        this.needKey = false
        const payload = new Uint8Array(buf, 10)
        let data = payload
        if (isKey && this.config) {
          data = new Uint8Array(this.config.length + payload.length)
          data.set(this.config, 0)
          data.set(payload, this.config.length)
        }
        this.decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: Number(view.getBigUint64(2)), data }))
      }
    }

    // Unsubscribe (the gateway keeps the phone's session warm for a while,
    // so a quick resume is fast). The canvas keeps the last frame.
    pause() {
      if (this.paused || this.closed) return
      this.paused = true
      this.live = false
      clearTimeout(this.retry)
      this.mux.remove(this)
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
      this.onState('paused')
    }

    resume() {
      if (!this.paused || this.closed) return
      this.paused = false
      this.mux.add(this)
    }

    close() {
      this.closed = true
      clearTimeout(this.retry)
      this.mux.remove(this)
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    }
  }

  window.GatewayStream = GatewayStream
})()
