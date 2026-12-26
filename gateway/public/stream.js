// Shared client for one gateway screen stream: WebSocket + WebCodecs H.264
// decoder drawing into a canvas. Used by the control viewer (full quality)
// and the wall tiles (thumb quality). Needs a secure context (HTTPS).
//
//   const s = new GatewayStream({ serial, profile: 'thumb', canvas, onState })
//   s.send({ t: 'touch', ... })   // control messages, see gateway.js handleInput
//   s.close()
//
// onState(state, detail): 'connecting' | 'live' | 'reconnecting'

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

  class GatewayStream {
    static supported() {
      return 'VideoDecoder' in window && window.isSecureContext
    }

    constructor({ serial, profile = 'full', canvas, onState, base = scriptBase }) {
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
      this.connect()
    }

    send(obj) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj))
    }

    connect() {
      if (this.closed) return
      this.config = null
      this.live = false
      this.onState('connecting')
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
      this.ws = new WebSocket(`${proto}//${location.host}${this.base}ws?serial=${encodeURIComponent(this.serial)}&profile=${this.profile}`)
      this.ws.binaryType = 'arraybuffer'
      this.ws.onmessage = e => { if (typeof e.data !== 'string') this.onBinary(e.data) }
      this.ws.onclose = e => {
        if (this.closed) return
        this.live = false
        this.onState('reconnecting', e.reason)
        setTimeout(() => this.connect(), 2000)
      }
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

    close() {
      this.closed = true
      if (this.ws) { this.ws.onclose = null; this.ws.close() }
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close()
    }
  }

  window.GatewayStream = GatewayStream
})()
