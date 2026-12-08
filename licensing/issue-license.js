#!/usr/bin/env node
// Issue a machine-locked license file for one client installation.
//
//   node licensing/issue-license.js --client "Acme Corp" --machine ABCD-1234-... [--days 365] [--out file]
//
// The client gets their machine code by running (on the install machine):
//   docker compose -f <their compose file> run --rm --no-deps spotify-healer node loader.js --machine-code
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const core = require('../common/protect/license-core')

const KEYS_DIR = path.join(__dirname, 'keys')

function parseArgs(argv) {
  const args = { days: '365' }
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1]
  return args
}

const args = parseArgs(process.argv.slice(2))
const machine = core.normalizeMachineCode(args.machine)
const days = Number(args.days)
if (!args.client || machine.length !== 32 || !(days > 0)) {
  console.error('usage: node licensing/issue-license.js --client "Name" --machine XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX [--days 365] [--out file]')
  process.exit(1)
}

let privateKeyPem, codeKey
try {
  privateKeyPem = fs.readFileSync(path.join(KEYS_DIR, 'signing-private.pem'), 'utf8')
  codeKey = Buffer.from(fs.readFileSync(path.join(KEYS_DIR, 'code-key.txt'), 'utf8').trim(), 'base64')
} catch {
  console.error('licensing/keys/ not found — run licensing/keygen.js first (or restore your key backup)')
  process.exit(1)
}

const issuedAt = Math.floor(Date.now() / 1000)
const licenseId = crypto.randomUUID()
const payload = {
  v: core.LICENSE_VERSION,
  product: core.PRODUCT,
  license_id: licenseId,
  client: args.client,
  issued_at: issuedAt,
  expires_at: issuedAt + Math.round(days * 86400),
  machine_bind: core.machineBinding(machine),
  key: core.wrapCodeKey(codeKey, machine, licenseId)
}
const license = core.signLicense(payload, privateKeyPem)

const slug = args.client.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const out = args.out || path.join(__dirname, 'licenses', `${slug}-${new Date(issuedAt * 1000).toISOString().slice(0, 10)}.json`)
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify(license, null, 2) + '\n')

// Keep a local register of what was issued to whom
const register = path.join(__dirname, 'licenses', 'issued.log')
fs.mkdirSync(path.dirname(register), { recursive: true })
fs.appendFileSync(register, `${new Date().toISOString()}\t${licenseId}\t${args.client}\t${machine.match(/.{4}/g).join('-')}\texpires ${new Date(payload.expires_at * 1000).toISOString().slice(0, 10)}\n`)

console.log(`License for ${args.client}`)
console.log(`  id:       ${licenseId}`)
console.log(`  machine:  ${machine.match(/.{4}/g).join('-')}`)
console.log(`  expires:  ${new Date(payload.expires_at * 1000).toISOString().slice(0, 10)} (${days} days)`)
console.log(`  file:     ${path.relative(process.cwd(), out)}`)
console.log('Send the file to the client; it goes in ./license/license.json next to their docker-compose file.')
