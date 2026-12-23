// Shared license primitives — used by the in-image loader and the vendor
// licensing CLI. No secrets live here: the signing key and code key are only
// on the vendor's machine (licensing/keys/) and in the CI build secret.
const crypto = require('crypto')

const PRODUCT = 'openstf'
const LICENSE_VERSION = 1

// Deterministic JSON (sorted keys) so signatures don't depend on key order
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  return JSON.stringify(value)
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')

// "ABCD-1234-..." → "ABCD1234..." so codes survive copy/paste formatting
function normalizeMachineCode(code) {
  return String(code || '').toUpperCase().replace(/[^0-9A-F]/g, '')
}

// sources: [[name, value], ...] read from the host
function machineCodeFromSources(sources) {
  const material = sources.map(([name, value]) => `${name}=${value}`).sort().join('\n')
  const hex = sha256('openstf-machine-v1\n' + material).slice(0, 32).toUpperCase()
  return hex.match(/.{4}/g).join('-')
}

// The license stores only this hash, never the machine code itself, so a copied
// license file alone can't be used to derive the code key.
function machineBinding(machineCode) {
  return sha256('openstf-bind-v1|' + normalizeMachineCode(machineCode))
}

function deriveKey(machineCode, salt, purpose) {
  return Buffer.from(crypto.hkdfSync('sha256', normalizeMachineCode(machineCode), salt, `openstf-${purpose}-v1`, 32))
}

function aesEncrypt(key, plaintext) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { iv, ct, tag: cipher.getAuthTag() }
}

function aesDecrypt(key, { iv, ct, tag }) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()])
}

// Encrypted service bundle on disk: iv(12) | tag(16) | ciphertext
function packBundle({ iv, tag, ct }) {
  return Buffer.concat([iv, tag, ct])
}

function unpackBundle(buf) {
  return { iv: buf.subarray(0, 12), tag: buf.subarray(12, 28), ct: buf.subarray(28) }
}

function wrapCodeKey(codeKey, machineCode, licenseId) {
  const { iv, ct, tag } = aesEncrypt(deriveKey(machineCode, licenseId, 'code-key'), codeKey)
  return { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: tag.toString('base64') }
}

function unwrapCodeKey(wrapped, machineCode, licenseId) {
  return aesDecrypt(deriveKey(machineCode, licenseId, 'code-key'), {
    iv: Buffer.from(wrapped.iv, 'base64'),
    ct: Buffer.from(wrapped.ct, 'base64'),
    tag: Buffer.from(wrapped.tag, 'base64')
  })
}

function signLicense(payload, privateKeyPem) {
  const signature = crypto.sign(null, Buffer.from(canonical(payload)), crypto.createPrivateKey(privateKeyPem))
  return { payload, signature: signature.toString('base64') }
}

function verifyLicense(license, publicKeyB64) {
  if (!license || typeof license.payload !== 'object' || typeof license.signature !== 'string') return false
  const pub = crypto.createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' })
  return crypto.verify(null, Buffer.from(canonical(license.payload)), pub, Buffer.from(license.signature, 'base64'))
}

module.exports = {
  PRODUCT,
  LICENSE_VERSION,
  canonical,
  normalizeMachineCode,
  machineCodeFromSources,
  machineBinding,
  deriveKey,
  aesEncrypt,
  aesDecrypt,
  packBundle,
  unpackBundle,
  wrapCodeKey,
  unwrapCodeKey,
  signLicense,
  verifyLicense
}
