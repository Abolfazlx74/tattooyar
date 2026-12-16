import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BG_DATA_DIR = path.resolve(__dirname, 'public/bg-removal-data')
const BG_ROUTE_PREFIX = '/bg-removal-data/'

function getImglyVersion() {
  try {
    const pkgPath = path.resolve(
      __dirname,
      'node_modules/@imgly/background-removal/package.json'
    )
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    return pkg.version || '1.7.0'
  } catch {
    return '1.7.0'
  }
}

function bgModelLocalCachePlugin() {
  const version = getImglyVersion()
  const remoteBase = `https://staticimgly.com/@imgly/background-removal-data/${version}/dist/`
  const inFlight = new Map()

  async function ensureLocalFile(fileName) {
    const localPath = path.join(BG_DATA_DIR, fileName)

    if (fs.existsSync(localPath)) {
      const stat = await fsp.stat(localPath)
      if (stat.size > 0) {
        return fsp.readFile(localPath)
      }
    }

    if (inFlight.has(fileName)) {
      return inFlight.get(fileName)
    }

    const downloadPromise = (async () => {
      await fsp.mkdir(BG_DATA_DIR, { recursive: true })
      const remoteUrl = `${remoteBase}${fileName}`
      const response = await fetch(remoteUrl)
      if (!response.ok) {
        throw new Error(
          `Failed to download ${fileName} from ${remoteUrl} (HTTP ${response.status})`
        )
      }

      const buffer = Buffer.from(await response.arrayBuffer())
      const tempPath = `${localPath}.${process.pid}.${Date.now()}.tmp`
      await fsp.writeFile(tempPath, buffer)
      await fsp.rename(tempPath, localPath)
      return buffer
    })()

    inFlight.set(fileName, downloadPromise)
    try {
      return await downloadPromise
    } finally {
      inFlight.delete(fileName)
    }
  }

  function attachMiddleware(middlewares) {
    middlewares.use(async (req, res, next) => {
      const rawUrl = (req.url || '').split('?')[0]
      if (!rawUrl.startsWith(BG_ROUTE_PREFIX)) {
        return next()
      }

      const fileName = rawUrl.slice(BG_ROUTE_PREFIX.length)
      if (!fileName || !/^[a-zA-Z0-9._-]+$/.test(fileName)) {
        res.statusCode = 400
        res.end('Invalid asset path')
        return
      }

      try {
        const buffer = await ensureLocalFile(fileName)
        const contentType = fileName.endsWith('.json')
          ? 'application/json; charset=utf-8'
          : 'application/octet-stream'

        res.setHeader('Content-Type', contentType)
        res.setHeader('Content-Length', buffer.length)
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
        res.setHeader(
          'Cache-Control',
          fileName === 'resources.json'
            ? 'public, max-age=3600'
            : 'public, max-age=31536000, immutable'
        )
        res.statusCode = 200
        res.end(buffer)
      } catch (error) {
        console.error(`[bg-model-cache] Error serving ${fileName}:`, error)
        res.statusCode = 502
        res.end(`Failed to load background-removal asset: ${fileName}`)
      }
    })
  }

  return {
    name: 'bg-model-local-cache',
    configureServer(server) {
      attachMiddleware(server.middlewares)
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares)
    },
  }
}

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), bgModelLocalCachePlugin()],
  worker: {
    format: 'es',
  },
  server: {
    host: true,
    headers: isolationHeaders,
  },
  preview: {
    host: true,
    headers: isolationHeaders,
  },
})
