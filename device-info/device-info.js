const express = require('express')
const r = require('rethinkdb')

const PORT = 9109
const DB = 'stf'
const TABLE = 'device_info'

const app = express()
app.use(express.json())

async function getConn() {
  return r.connect({
    host: process.env.RETHINKDB_HOST || '127.0.0.1',
    port: parseInt(process.env.RETHINKDB_PORT || '28015', 10),
    db: DB,
  })
}

// Returns true once the table exists. On a fresh install STF may not have
// created the `stf` database yet, so the caller retries until it has.
async function ensureTable() {
  let conn
  try {
    conn = await getConn()
    const tables = await r.tableList().run(conn)
    if (!tables.includes(TABLE)) {
      await r.tableCreate(TABLE, { primaryKey: 'serial' }).run(conn)
      console.log('Created table:', TABLE)
    }
    return true
  } catch (err) {
    console.error('Failed to ensure table (retrying in 10s):', err.message)
    return false
  } finally {
    if (conn) await conn.close()
  }
}

async function ensureTableWithRetry() {
  while (!(await ensureTable())) {
    await new Promise(resolve => setTimeout(resolve, 10000))
  }
}

// GET /api/device-info — all devices
app.get('/api/device-info', async (_req, res) => {
  let conn
  try {
    conn = await getConn()
    const cursor = await r.table(TABLE).run(conn)
    const docs = await cursor.toArray()
    // Return as { serial: { label, account, password, activationDate } }
    const result = {}
    docs.forEach(d => {
      const { serial, ...fields } = d
      result[serial] = fields
    })
    res.json(result)
  } catch (err) {
    console.error('GET all error:', err.message)
    res.status(500).json({ error: err.message })
  } finally {
    if (conn) await conn.close()
  }
})

// GET /api/device-info/:serial — single device
app.get('/api/device-info/:serial', async (req, res) => {
  let conn
  try {
    conn = await getConn()
    const doc = await r.table(TABLE).get(req.params.serial).run(conn)
    if (!doc) return res.json({})
    const { serial, ...fields } = doc
    res.json(fields)
  } catch (err) {
    console.error('GET error:', err.message)
    res.status(500).json({ error: err.message })
  } finally {
    if (conn) await conn.close()
  }
})

// PUT /api/device-info/:serial — upsert device info
app.put('/api/device-info/:serial', async (req, res) => {
  let conn
  try {
    const { label, account, password, activationDate } = req.body
    const doc = {
      serial: req.params.serial,
      label: label || '',
      account: account || '',
      password: password || '',
      activationDate: activationDate || '',
      updatedAt: Date.now()
    }
    conn = await getConn()
    await r.table(TABLE).insert(doc, { conflict: 'replace' }).run(conn)
    res.json({ ok: true })
  } catch (err) {
    console.error('PUT error:', err.message)
    res.status(500).json({ error: err.message })
  } finally {
    if (conn) await conn.close()
  }
})

app.listen(PORT, () => {
  console.log('Device info service running on :' + PORT)
})
ensureTableWithRetry()
