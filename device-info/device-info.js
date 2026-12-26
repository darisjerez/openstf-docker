const express = require('express')
const fs = require('fs')
const path = require('path')

const PORT = 9109
// One JSON file: { serial: { label, account, password, activationDate, updatedAt } }.
// Same shape as GET /api/device-info, so a v2 install migrates with
//   curl -s http://localhost:9109/api/device-info > data/device-info/device-info.json
const DATA_FILE = process.env.DEVICE_INFO_FILE || '/data/device-info.json'

const app = express()
app.use(express.json())

function load() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') return {}
    // Never start with an empty store over a file we could not read — saving
    // would wipe it.
    console.error(`Cannot read ${DATA_FILE}: ${err.message}`)
    process.exit(1)
  }
}

const store = load()
const hadStoreFile = fs.existsSync(DATA_FILE)

// Write to a temp file and rename, so a crash mid-write never leaves a
// truncated store behind.
function save() {
  const tmp = DATA_FILE + '.tmp'
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2))
  fs.renameSync(tmp, DATA_FILE)
}

// GET /api/device-info — all devices
app.get('/api/device-info', (_req, res) => {
  res.json(store)
})

// GET /api/device-info/:serial — single device
app.get('/api/device-info/:serial', (req, res) => {
  res.json(store[req.params.serial] || {})
})

// PUT /api/device-info/:serial — upsert device info
app.put('/api/device-info/:serial', (req, res) => {
  try {
    const { label, account, password, activationDate } = req.body
    store[req.params.serial] = {
      label: label || '',
      account: account || '',
      password: password || '',
      activationDate: activationDate || '',
      updatedAt: Date.now()
    }
    save()
    res.json({ ok: true })
  } catch (err) {
    console.error('PUT error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

// Up to v2 the data lived in RethinkDB (stf.device_info). With no store file
// yet, copy it over once. Edits made before the import finishes win.
async function importFromRethinkDB() {
  const r = require('rethinkdb')
  const host = process.env.RETHINKDB_HOST || '127.0.0.1'
  const port = parseInt(process.env.RETHINKDB_PORT || '28015', 10)
  let conn
  try {
    conn = await r.connect({ host, port, db: 'stf', timeout: 5 })
    if (!(await r.tableList().run(conn)).includes('device_info')) {
      console.log(`Imported 0 devices from RethinkDB ${host}:${port} (no device_info table)`)
      return
    }
    const docs = await (await r.table('device_info').run(conn)).toArray()
    let added = 0
    for (const { serial, ...fields } of docs) {
      if (store[serial]) continue
      store[serial] = fields
      added++
    }
    if (added) save()
    console.log(`Imported ${added} devices from RethinkDB ${host}:${port}`)
  } catch (err) {
    console.log(`No RethinkDB data imported (${err.message})`)
  } finally {
    if (conn) conn.close()
  }
}

app.listen(PORT, () => {
  console.log(`Device info service running on :${PORT} (${Object.keys(store).length} devices in ${DATA_FILE})`)
  if (!hadStoreFile) importFromRethinkDB()
})
