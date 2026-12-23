// Build-time protection for client images. For each service entry: bundle our
// code (npm packages stay external), obfuscate, and encrypt with the code key.
// Also emits the obfuscated loader with the license public key baked in.
//
// node common/protect/build.js --src healer --entries spotify-healer.js --out /out --code-key-file /run/secrets/code_key
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')
const JavaScriptObfuscator = require('javascript-obfuscator')
const core = require('./license-core')

const PUBLIC_KEY_FILE = path.join(__dirname, '..', 'license-public-key.txt')

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1]
  for (const k of ['src', 'entries', 'out', 'code-key-file']) {
    if (!args[k]) throw new Error(`missing --${k}`)
  }
  return args
}

// Service code: moderate settings — it runs continuously, so avoid the heavy
// control-flow transforms that slow hot paths.
const SERVICE_OBFUSCATION = {
  target: 'node',
  compact: true,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  splitStrings: true,
  splitStringsChunkLength: 8,
  transformObjectKeys: true
}

// Loader: runs once at startup, so use everything that makes the license logic
// hard to follow or patch.
const LOADER_OBFUSCATION = {
  ...SERVICE_OBFUSCATION,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 1,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.4,
  stringArrayEncoding: ['rc4'],
  stringArrayThreshold: 1,
  numbersToExpressions: true
}

async function bundle(entryPoint, define = {}) {
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    target: 'node18',
    packages: 'external',
    define,
    minify: true,
    legalComments: 'none',
    write: false
  })
  return result.outputFiles[0].text
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  const codeKey = Buffer.from(fs.readFileSync(args['code-key-file'], 'utf8').trim(), 'base64')
  if (codeKey.length !== 32) throw new Error('code key must be 32 bytes, base64-encoded')
  if (!fs.existsSync(PUBLIC_KEY_FILE)) throw new Error('common/license-public-key.txt missing — run licensing/keygen.js first')
  const publicKey = fs.readFileSync(PUBLIC_KEY_FILE, 'utf8').trim()

  fs.mkdirSync(args.out, { recursive: true })

  for (const entry of args.entries.split(',')) {
    const name = path.basename(entry, '.js')
    const code = await bundle(path.join(args.src, entry))
    const obfuscated = JavaScriptObfuscator.obfuscate(code, SERVICE_OBFUSCATION).getObfuscatedCode()
    fs.writeFileSync(path.join(args.out, `${name}.enc`), core.packBundle(core.aesEncrypt(codeKey, Buffer.from(obfuscated))))
    console.log(`protected ${entry} → ${name}.enc`)
  }

  const loader = await bundle(path.join(__dirname, 'loader.js'), { __OPENSTF_PUBLIC_KEY__: JSON.stringify(publicKey) })
  fs.writeFileSync(path.join(args.out, 'loader.js'), JavaScriptObfuscator.obfuscate(loader, LOADER_OBFUSCATION).getObfuscatedCode())
  console.log('wrote obfuscated loader.js')
}

main().catch(err => {
  console.error(`[protect] ${err.message}`)
  process.exit(1)
})
