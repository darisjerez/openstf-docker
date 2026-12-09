// Runtime loader shipped in client images (bundled + obfuscated at build time).
// Verifies the offline license, then decrypts the service bundle in memory and
// runs it. Usage: node loader.js <service>  |  node loader.js --machine-code
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const Module = require('module')
const core = require('./license-core')

// Injected by build.js (esbuild define)
const PUBLIC_KEY_B64 = __OPENSTF_PUBLIC_KEY__

const LICENSE_FILE = '/license/license.json'
const STATE_DIR = '/license-state'
// Linux compose: hardware UUID + host /etc/machine-id
const LINUX_ID_SOURCES = [
  ['dmi', '/sys/class/dmi/id/product_uuid'],
  ['machine-id', '/host-id/machine-id']
]
// Docker Desktop compose: the engine ID only. It lives on Docker's data disk;
// the Docker Desktop VM's hardware UUID is not guaranteed to survive restarts.
const ENGINE_ID_FILE = '/host-id/engine-id'
const CLOCK_TOLERANCE = 24 * 3600            // seconds the clock may move backwards
const RECHECK_INTERVAL = 6 * 3600 * 1000
const WARN_DAYS = 30

function fail(msg, machineCode) {
  console.error(`[license] ${msg}`)
  if (machineCode) console.error(`[license] machine code for this installation: ${machineCode}`)
  process.exit(1)
}

function readId(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    return ''  // source not present on this platform
  }
}

function readMachineCode() {
  const engineId = readId(ENGINE_ID_FILE)
  const sources = engineId
    ? [['engine-id', engineId]]
    : LINUX_ID_SOURCES.map(([name, file]) => [name, readId(file)]).filter(([, value]) => value)
  if (!sources.length) fail('no machine identity available — check the host-id volume mounts in docker-compose')
  return core.machineCodeFromSources(sources)
}

function now() {
  return Math.floor(Date.now() / 1000)
}

// Tamper-evident record of the latest time seen, to catch clock rollback.
function checkClock(service, machineCode, licenseId) {
  const file = path.join(STATE_DIR, `${service}.state`)
  const key = core.deriveKey(machineCode, licenseId, 'state')
  const mac = (t) => crypto.createHmac('sha256', key).update(`${service}|${t}`).digest('hex')

  let lastSeen = 0
  if (fs.existsSync(file)) {
    let state
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { state = null }
    if (!state || typeof state.t !== 'number' || state.mac !== mac(state.t)) {
      fail('license state is corrupted or was modified', machineCode)
    }
    lastSeen = state.t
    if (lastSeen - now() > CLOCK_TOLERANCE) fail('system clock is earlier than the last recorded run', machineCode)
  }
  const t = Math.max(lastSeen, now())
  try {
    fs.writeFileSync(file, JSON.stringify({ t, mac: mac(t) }))
  } catch (err) {
    fail(`cannot write license state to ${STATE_DIR} (${err.code || err.message})`, machineCode)
  }
}

function loadLicense(service, machineCode) {
  let license
  try {
    license = JSON.parse(fs.readFileSync(LICENSE_FILE, 'utf8'))
  } catch (err) {
    fail(err.code === 'ENOENT'
      ? `no license file at ${LICENSE_FILE} — send the machine code below to your vendor`
      : `license file is unreadable (${err.message})`, machineCode)
  }
  if (!core.verifyLicense(license, PUBLIC_KEY_B64)) fail('license signature is invalid', machineCode)

  const p = license.payload
  if (p.product !== core.PRODUCT || p.v !== core.LICENSE_VERSION) fail('license is not for this product', machineCode)
  if (p.machine_bind !== core.machineBinding(machineCode)) fail('license was issued for a different machine', machineCode)
  if (now() >= p.expires_at) fail(`license expired on ${new Date(p.expires_at * 1000).toISOString().slice(0, 10)}`, machineCode)

  checkClock(service, machineCode, p.license_id)

  const daysLeft = Math.floor((p.expires_at - now()) / 86400)
  console.log(`[license] ok: ${p.client}, expires ${new Date(p.expires_at * 1000).toISOString().slice(0, 10)} (${daysLeft} days)`)
  if (daysLeft <= WARN_DAYS) console.warn(`[license] WARNING: license expires in ${daysLeft} days — contact your vendor to renew`)
  return p
}

function runBundle(service, codeKey, machineCode) {
  const bundlePath = path.join(__dirname, `${service}.enc`)
  let code
  try {
    code = core.aesDecrypt(codeKey, core.unpackBundle(fs.readFileSync(bundlePath))).toString('utf8')
  } catch (err) {
    fail(err.code === 'ENOENT' ? `unknown service "${service}"` : 'license does not match this build', machineCode)
  }
  codeKey.fill(0)
  const filename = path.join(__dirname, `${service}.js`)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(__dirname)
  mod._compile(code, filename)
}

function main() {
  const arg = process.argv[2]
  const machineCode = readMachineCode()
  if (arg === '--machine-code') {
    console.log(machineCode)
    return
  }
  if (!arg) fail('usage: node loader.js <service> | --machine-code')

  const license = loadLicense(arg, machineCode)
  let codeKey
  try {
    codeKey = core.unwrapCodeKey(license.key, machineCode, license.license_id)
  } catch {
    fail('license key could not be unlocked on this machine', machineCode)
  }

  // Stop the service once the license lapses, without needing a restart
  setInterval(() => {
    if (now() >= license.expires_at) fail('license expired', machineCode)
    checkClock(arg, machineCode, license.license_id)
  }, RECHECK_INTERVAL).unref()

  runBundle(arg, codeKey, machineCode)
}

main()
