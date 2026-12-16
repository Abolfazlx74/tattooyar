import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FRONTEND_DIR = path.resolve(__dirname, '..')
const OUTPUT_DIR = path.join(FRONTEND_DIR, 'public', 'bg-removal-data')

const pkgPath = path.join(
  FRONTEND_DIR,
  'node_modules',
  '@imgly',
  'background-removal',
  'package.json'
)
const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '1.7.0'
const REMOTE_BASE = `https://staticimgly.com/@imgly/background-removal-data/${version}/dist/`

// Default required assets for local offline CPU WASM + medium (isnet_fp16) model
const REQUIRED_KEYS = [
  '/onnxruntime-web/ort-wasm-simd-threaded.wasm',
  '/onnxruntime-web/ort-wasm-simd-threaded.mjs',
  '/models/isnet_fp16',
]

async function fetchWithRetry(url, attempts = 3) {
  let lastError
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url)
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`)
      }
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      lastError = err
      if (i < attempts) {
        await new Promise((r) => setTimeout(r, 1000 * i))
      }
    }
  }
  throw lastError
}

async function main() {
  await fsp.mkdir(OUTPUT_DIR, { recursive: true })

  const manifestPath = path.join(OUTPUT_DIR, 'resources.json')
  let manifest
  if (fs.existsSync(manifestPath)) {
    manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
    console.log('Using existing local resources.json')
  } else {
    console.log(`Downloading resources.json (v${version})...`)
    const manifestBuf = await fetchWithRetry(`${REMOTE_BASE}resources.json`)
    const tmpPath = `${manifestPath}.tmp`
    await fsp.writeFile(tmpPath, manifestBuf)
    await fsp.rename(tmpPath, manifestPath)
    manifest = JSON.parse(manifestBuf.toString('utf8'))
  }

  const chunksToFetch = []
  for (const key of REQUIRED_KEYS) {
    const entry = manifest[key]
    if (!entry) {
      throw new Error(`Manifest missing key: ${key}`)
    }
    for (const chunk of entry.chunks) {
      const expectedSize = chunk.offsets[1] - chunk.offsets[0]
      chunksToFetch.push({ key, name: chunk.name, expectedSize })
    }
  }

  let downloaded = 0
  let skipped = 0
  const total = chunksToFetch.length
  const CONCURRENCY = 4

  async function worker(queue) {
    while (queue.length > 0) {
      const item = queue.shift()
      const destPath = path.join(OUTPUT_DIR, item.name)

      if (fs.existsSync(destPath)) {
        const stat = await fsp.stat(destPath)
        if (stat.size === item.expectedSize) {
          skipped++
          continue
        }
      }

      const buf = await fetchWithRetry(`${REMOTE_BASE}${item.name}`)
      if (buf.length !== item.expectedSize) {
        throw new Error(
          `Size mismatch for ${item.name}: expected ${item.expectedSize}, got ${buf.length}`
        )
      }

      const tmpPath = `${destPath}.tmp`
      await fsp.writeFile(tmpPath, buf)
      await fsp.rename(tmpPath, destPath)
      downloaded++
      console.log(
        `[${downloaded + skipped}/${total}] Saved ${item.name} (${(
          buf.length /
          1024 /
          1024
        ).toFixed(2)} MB) for ${item.key}`
      )
    }
  }

  const queue = [...chunksToFetch]
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(queue)))

  console.log(
    `Done! Downloaded: ${downloaded}, Already cached: ${skipped}, Total chunks: ${total}`
  )
  console.log(`Local offline model directory: ${OUTPUT_DIR}`)
}

main().catch((err) => {
  console.error('Model download failed:', err)
  process.exit(1)
})
