const express = require('express')
const { execFile } = require('child_process')
const app = express()
const PORT = 9106
const HEAL_INTERVAL_MIN = 240000  // 4 minutes
const HEAL_INTERVAL_MAX = 360000  // 6 minutes
const ADB_TIMEOUT = 10000
// Always pass an explicit -H. adb only auto-starts a server when the host is
// unset or "localhost"; with 127.0.0.1 it fails instead. A server started in
// this container has no USB access but still binds :5037 on the host network,
// hiding every device from STF until it is killed.
const ADB_GLOBAL_ARGS = [
  '-H', process.env.ADB_HOST || '127.0.0.1',
  '-P', process.env.ADB_PORT || '5037',
]

const DEFAULT_PACKAGE = 'com.spotify.music'
const DEFAULT_COMPONENT = 'com.spotify.music/.MainActivity'
// Values end up inside an `adb shell` command string, so only allow plain identifiers.
const PKG_RE = /^[A-Za-z0-9_.]+$/
const COMPONENT_RE = /^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/

// State per device (one watched app per device): { serial: { package, component, watching, spotifyRunning, spotifyPlaying, healCount, healsLaunched, healsPlaySent, lastHealAction, lastError, _timer, _healing } }
const devices = {}

function adb(serial, args) {
  return new Promise((resolve, reject) => {
    execFile('adb', [...ADB_GLOBAL_ARGS, '-s', serial, ...args], { timeout: ADB_TIMEOUT }, (err, stdout, stderr) => {
      if (err) return reject(err)
      resolve(stdout.trim())
    })
  })
}

async function healCycle(serial) {
  const state = devices[serial]
  if (!state || !state.watching || state._healing) return
  state._healing = true

  try {
    // Fetch device model name (once)
    if (!state.model) {
      try {
        state.model = await adb(serial, ['shell', 'getprop', 'ro.product.model'])
      } catch (e) { /* retry next cycle */ }
    }

    const pkg = state.package
    // Only media apps get play commands; other apps are just kept running
    const isMediaApp = () => pkg === DEFAULT_PACKAGE || state.seenMediaSession

    // Step 1: Is the app running?
    let pid = ''
    try {
      pid = await adb(serial, ['shell', 'pidof', pkg])
    } catch (e) {
      // pidof returns non-zero if process not found
    }

    state.spotifyRunning = pid.length > 0

    if (!state.spotifyRunning) {
      // App not running — launch it
      state.lastHealAction = `launched ${pkg}`
      state.healCount++
      state.healsLaunched++
      console.log(`[${serial}] ${pkg} not running — launching`)
      if (state.component) {
        await adb(serial, ['shell', 'am', 'start', '--user', 'current', '-n', state.component])
      } else {
        await adb(serial, ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'])
      }
      await new Promise(r => setTimeout(r, 3000))
      if (isMediaApp()) {
        // Send play command after launch
        await adb(serial, ['shell', 'input', 'keyevent', '126'])
        state.spotifyPlaying = true // optimistic
      }
    } else {
      // Step 2: Is it playing?
      let mediaDump = ''
      try {
        mediaDump = await adb(serial, ['shell', 'dumpsys', 'media_session'])
      } catch (e) {
        state.lastError = 'dumpsys failed: ' + e.message
        state.errorsTotal++
        state.errorsByType.dumpsys_parse++
        state._healing = false
        return
      }

      // Parse for the app's media session and check state=3 (playing)
      const section = extractMediaSession(mediaDump, pkg)
      if (section) state.seenMediaSession = true
      const isPlaying = !!section && /state=3/.test(section)
      state.spotifyPlaying = isPlaying

      if (!isPlaying && isMediaApp()) {
        state.lastHealAction = 'sent play command'
        state.healCount++
        state.healsPlaySent++
        console.log(`[${serial}] ${pkg} paused — sending play`)
        await adb(serial, ['shell', 'input', 'keyevent', '126'])
        state.spotifyPlaying = true // optimistic
      }
    }

    state.lastError = null
    state.lastSuccessTimestamp = Date.now()
  } catch (err) {
    state.lastError = err.message
    state.errorsTotal++
    if (err.killed || (err.message && err.message.includes('TIMEOUT'))) {
      state.errorsByType.adb_timeout++
    } else {
      state.errorsByType.adb_failed++
    }
    console.error(`[${serial}] heal error:`, err.message)
  } finally {
    state._healing = false
  }
}

function extractMediaSession(dump, pkg) {
  // Find the section for the app's media session
  const lines = dump.split('\n')
  let inSpotify = false
  let section = []
  let braceDepth = 0

  for (const line of lines) {
    if (line.includes(pkg) && !inSpotify) {
      inSpotify = true
      section = [line]
      braceDepth = (line.match(/{/g) || []).length - (line.match(/}/g) || []).length
      continue
    }
    if (inSpotify) {
      section.push(line)
      braceDepth += (line.match(/{/g) || []).length - (line.match(/}/g) || []).length
      if (braceDepth <= 0) break
    }
  }

  return inSpotify ? section.join('\n') : null
}

function startWatching(serial, duration, pkg = DEFAULT_PACKAGE, component = null) {
  if (!component && pkg === DEFAULT_PACKAGE) component = DEFAULT_COMPONENT
  const existing = devices[serial]
  if (existing && existing.watching) {
    if (existing.package === pkg) return existing
    // A device can only keep one app playing — switch the watcher to the new app
    stopWatching(serial)
  }

  const state = {
    package: pkg,
    component,
    seenMediaSession: false,
    watching: true,
    spotifyRunning: false,
    spotifyPlaying: false,
    healCount: 0,
    healsLaunched: 0,
    healsPlaySent: 0,
    model: '',
    lastHealAction: null,
    lastError: null,
    errorsTotal: 0,
    errorsByType: { adb_timeout: 0, adb_failed: 0, dumpsys_parse: 0 },
    lastSuccessTimestamp: 0,
    duration: duration || 0,
    expiresAt: duration > 0 ? Date.now() + duration : 0,
    _healing: false,
    _timer: null,
    _durationTimer: null
  }

  // Auto-stop after duration
  if (duration > 0) {
    state._durationTimer = setTimeout(() => {
      console.log(`[${serial}] duration expired — stopping`)
      stopWatching(serial)
    }, duration)
  }

  // Schedule heal cycles with randomized intervals (4–6 min) to avoid detectable patterns
  function scheduleNext() {
    const jitter = HEAL_INTERVAL_MIN + Math.floor(Math.random() * (HEAL_INTERVAL_MAX - HEAL_INTERVAL_MIN))
    state._timer = setTimeout(async () => {
      await healCycle(serial)
      if (state.watching) scheduleNext()
    }, jitter)
  }
  // Stagger first cycle with a random delay so devices don't all heal at once
  const stagger = Math.floor(Math.random() * HEAL_INTERVAL_MAX)
  state._staggerTimer = setTimeout(() => {
    healCycle(serial)
    scheduleNext()
  }, stagger)
  devices[serial] = state
  console.log(`[${serial}] watcher started for ${pkg} (first cycle in ${Math.round(stagger / 1000)}s, interval: ${HEAL_INTERVAL_MIN/1000}–${HEAL_INTERVAL_MAX/1000}s, duration: ${duration ? duration / 1000 + 's' : 'infinite'})`)
  return state
}

function stopWatching(serial) {
  const state = devices[serial]
  if (!state) return false
  state.watching = false
  if (state._staggerTimer) clearTimeout(state._staggerTimer)
  if (state._timer) clearTimeout(state._timer)
  if (state._durationTimer) clearTimeout(state._durationTimer)
  delete devices[serial]
  console.log(`[${serial}] watcher stopped`)
  return true
}

function publicState(state) {
  if (!state) return null
  return {
    package: state.package,
    component: state.component,
    watching: state.watching,
    spotifyRunning: state.spotifyRunning,
    spotifyPlaying: state.spotifyPlaying,
    healCount: state.healCount,
    healsLaunched: state.healsLaunched,
    healsPlaySent: state.healsPlaySent,
    model: state.model,
    lastHealAction: state.lastHealAction,
    lastError: state.lastError,
    errorsTotal: state.errorsTotal,
    lastSuccessTimestamp: state.lastSuccessTimestamp,
    duration: state.duration,
    expiresAt: state.expiresAt
  }
}

app.use(express.json())

// CORS middleware
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.header('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

// GET /api/status — all watcher states
app.get('/api/status', (req, res) => {
  const result = {}
  for (const serial of Object.keys(devices)) {
    result[serial] = publicState(devices[serial])
  }
  res.json(result)
})

// POST /api/watch/:serial — start watching
app.post('/api/watch/:serial', (req, res) => {
  const { duration = 0, package: pkg, component } = req.body || {}
  if (pkg && !PKG_RE.test(pkg)) return res.status(400).json({ error: 'invalid package' })
  if (component && !COMPONENT_RE.test(component)) return res.status(400).json({ error: 'invalid component' })
  const state = startWatching(req.params.serial, duration, pkg || DEFAULT_PACKAGE, component || null)
  res.json(publicState(state))
})

// DELETE /api/watch/:serial — stop watching
app.delete('/api/watch/:serial', (req, res) => {
  const removed = stopWatching(req.params.serial)
  res.json({ ok: removed })
})

// GET /api/watch/:serial — single device state
app.get('/api/watch/:serial', (req, res) => {
  const state = devices[req.params.serial]
  if (!state) return res.status(404).json({ error: 'not watched' })
  res.json(publicState(state))
})

// POST /api/find/:serial — flash device screen to locate it physically
app.post('/api/find/:serial', async (req, res) => {
  const serial = req.params.serial
  try {
    // Flash screen: max brightness, show a bright white activity, then restore
    // Method: toggle screen brightness to max, flash with colored overlay via settings
    const origBrightness = await adb(serial, ['shell', 'settings', 'get', 'system', 'screen_brightness']).catch(() => '128')

    // Set max brightness
    await adb(serial, ['shell', 'settings', 'put', 'system', 'screen_brightness_mode', '0'])
    await adb(serial, ['shell', 'settings', 'put', 'system', 'screen_brightness', '255'])

    // Flash: cycle screen off/on rapidly 3 times
    for (let i = 0; i < 3; i++) {
      await adb(serial, ['shell', 'input', 'keyevent', '26']) // power toggle
      await new Promise(r => setTimeout(r, 400))
      await adb(serial, ['shell', 'input', 'keyevent', '26']) // power toggle
      await new Promise(r => setTimeout(r, 400))
    }

    // Restore brightness after a delay
    setTimeout(async () => {
      try {
        await adb(serial, ['shell', 'settings', 'put', 'system', 'screen_brightness', origBrightness.trim()])
      } catch (e) { /* best effort */ }
    }, 5000)

    res.json({ ok: true, serial })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── App View: list / launch / foreground app ──
// All app commands target the foreground Android user — devices can run several
// users (one per Spotify account), and `cmd package` otherwise defaults to user 0.

// GET /api/apps/:serial — launchable apps as [{ package, component }]
app.get('/api/apps/:serial', async (req, res) => {
  const serial = req.params.serial
  try {
    const out = await adb(serial, ['shell', 'cmd', 'package', 'query-activities', '--brief', '--user', 'current',
      '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER']).catch(() => '')
    const apps = new Map()
    for (const line of out.split('\n')) {
      const comp = line.trim()
      if (!COMPONENT_RE.test(comp)) continue
      const pkg = comp.split('/')[0]
      if (!apps.has(pkg)) apps.set(pkg, comp)
    }
    // Older Android without query-activities: fall back to user-installed packages
    if (apps.size === 0) {
      const pkgs = await adb(serial, ['shell', 'pm', 'list', 'packages', '-3', '--user', 'current'])
      for (const line of pkgs.split('\n')) {
        const pkg = line.replace(/^package:/, '').trim()
        if (PKG_RE.test(pkg)) apps.set(pkg, null)
      }
    }
    const result = [...apps.entries()]
      .map(([pkg, component]) => ({ package: pkg, component }))
      .sort((a, b) => a.package.localeCompare(b.package))
    res.json(result)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/apps/:serial/launch — bring an app to the foreground (resumes its existing task)
app.post('/api/apps/:serial/launch', async (req, res) => {
  const serial = req.params.serial
  const { package: pkg, component } = req.body || {}
  if (!pkg || !PKG_RE.test(pkg)) return res.status(400).json({ error: 'invalid package' })
  if (component && !COMPONENT_RE.test(component)) return res.status(400).json({ error: 'invalid component' })
  try {
    if (component) {
      await adb(serial, ['shell', 'am', 'start', '--user', 'current', '-a', 'android.intent.action.MAIN',
        '-c', 'android.intent.category.LAUNCHER', '-f', '0x10200000', '-n', component])
    } else {
      await adb(serial, ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'])
    }
    res.json({ ok: true, serial, package: pkg })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// GET /api/apps/:serial/current — package currently in the foreground
app.get('/api/apps/:serial/current', async (req, res) => {
  try {
    const out = await adb(req.params.serial, ['shell', 'dumpsys', 'activity', 'activities'])
    const m = out.match(/(?:mResumedActivity|topResumedActivity|ResumedActivity)[:=][^\n]*?\s([A-Za-z0-9_.]+)\/[A-Za-z0-9_.$]+/)
    res.json({ package: m ? m[1] : null })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// GET /metrics — Prometheus metrics
app.get('/metrics', (req, res) => {
  const lines = [
    '# HELP spotify_healer_watching Whether the watcher is active for a device',
    '# TYPE spotify_healer_watching gauge',
    '# HELP spotify_healer_playing Whether Spotify is currently playing on a device',
    '# TYPE spotify_healer_playing gauge',
    '# HELP spotify_healer_heal_total Number of heal actions performed',
    '# TYPE spotify_healer_heal_total counter',
    '# HELP spotify_healer_heals_total Number of heal actions by type',
    '# TYPE spotify_healer_heals_total counter',
    '# HELP spotify_healer_errors_total Cumulative heal errors by type',
    '# TYPE spotify_healer_errors_total counter',
    '# HELP spotify_healer_last_success_timestamp Unix timestamp of last successful heal cycle',
    '# TYPE spotify_healer_last_success_timestamp gauge'
  ]

  for (const [serial, state] of Object.entries(devices)) {
    const model = state.model || ''
    const labels = `serial="${serial}",model="${model}",app="${state.package}"`
    lines.push(`spotify_healer_watching{${labels}} ${state.watching ? 1 : 0}`)
    lines.push(`spotify_healer_playing{${labels}} ${state.spotifyPlaying ? 1 : 0}`)
    lines.push(`spotify_healer_heal_total{${labels}} ${state.healCount}`)
    lines.push(`spotify_healer_heals_total{${labels},action="launched"} ${state.healsLaunched}`)
    lines.push(`spotify_healer_heals_total{${labels},action="play_sent"} ${state.healsPlaySent}`)
    lines.push(`spotify_healer_errors_total{${labels},type="adb_timeout"} ${state.errorsByType.adb_timeout}`)
    lines.push(`spotify_healer_errors_total{${labels},type="adb_failed"} ${state.errorsByType.adb_failed}`)
    lines.push(`spotify_healer_errors_total{${labels},type="dumpsys_parse"} ${state.errorsByType.dumpsys_parse}`)
    if (state.lastSuccessTimestamp > 0) {
      lines.push(`spotify_healer_last_success_timestamp{${labels}} ${Math.floor(state.lastSuccessTimestamp / 1000)}`)
    }
  }

  res.set('Content-Type', 'text/plain; version=0.0.4')
  res.send(lines.join('\n') + '\n')
})

;(async () => {
  app.listen(PORT, () => {
    console.log(`Spotify Healer listening on :${PORT}`)
  })
})()
