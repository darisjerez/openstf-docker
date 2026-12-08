#!/usr/bin/env node
// One-time vendor setup: creates the license signing key pair and the code
// encryption key. Re-running would invalidate every image and license already
// issued, so it refuses to overwrite unless --force is passed.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const KEYS_DIR = path.join(__dirname, 'keys')
const PRIVATE_KEY = path.join(KEYS_DIR, 'signing-private.pem')
const CODE_KEY = path.join(KEYS_DIR, 'code-key.txt')
const PUBLIC_KEY = path.join(__dirname, '..', 'common', 'license-public-key.txt')

const force = process.argv.includes('--force')
if (!force && [PRIVATE_KEY, CODE_KEY].some(f => fs.existsSync(f))) {
  console.error('Keys already exist in licensing/keys/. Regenerating invalidates every issued license')
  console.error('and every published image. Re-run with --force only if you really mean it.')
  process.exit(1)
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 })
fs.writeFileSync(PRIVATE_KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
fs.writeFileSync(CODE_KEY, crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600 })
fs.writeFileSync(PUBLIC_KEY, publicKey.export({ type: 'spki', format: 'der' }).toString('base64') + '\n')

console.log(`wrote ${path.relative(process.cwd(), PRIVATE_KEY)}   (SECRET — signs licenses)`)
console.log(`wrote ${path.relative(process.cwd(), CODE_KEY)}          (SECRET — encrypts service code)`)
console.log(`wrote ${path.relative(process.cwd(), PUBLIC_KEY)} (public — commit this)`)
console.log('')
console.log('Next:')
console.log('  1. Back up licensing/keys/ somewhere safe and offline. Losing it means re-licensing every client.')
console.log('  2. Give CI the code key:  gh secret set CODE_KEY < licensing/keys/code-key.txt')
console.log('  3. Commit common/license-public-key.txt')
