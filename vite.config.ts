import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { createReadStream, statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

/**
 * Dev-only middleware: serve /ort/* from public/ort/ ourselves so that
 * onnxruntime-web's dynamic `import('/ort/ort-wasm-simd-threaded.jsep.mjs')`
 * resolves cleanly. In `vite dev` any module import whose URL points inside
 * /public/ is refused by Vite with:
 *   "This file is in /public and will be copied as-is during build …
 *    should not be imported from source code."
 * — because /public/ bypasses the module pipeline. By matching /ort/* early
 * in configureServer() we serve the .mjs loader and its .wasm companion as
 * plain static assets with the correct Content-Type, before Vite's own
 * public-asset handler gets a look.
 *
 * Production (vite build / vite preview / Vercel) already serves these from
 * dist/ort/ (copied from public/ort/), so this plugin only runs in dev.
 */
function serveOrtInDev(): Plugin {
  return {
    name: 'serve-ort-in-dev',
    apply: 'serve',
    configureServer(server) {
      const ortDir = resolvePath(server.config.root, 'public', 'ort')
      server.middlewares.use('/ort', (req, res, next) => {
        // req.url is relative to the mount path, e.g. '/ort-wasm-simd-threaded.jsep.mjs'
        const url = (req.url ?? '/').split('?')[0].split('#')[0]
        // Reject path traversal.
        if (url.includes('..')) { next(); return }
        const fsPath = resolvePath(ortDir, '.' + url)
        if (!fsPath.startsWith(ortDir)) { next(); return }
        let stat
        try { stat = statSync(fsPath) } catch { next(); return }
        if (!stat.isFile()) { next(); return }
        const ct = url.endsWith('.mjs')
          ? 'text/javascript; charset=utf-8'
          : url.endsWith('.wasm')
            ? 'application/wasm'
            : 'application/octet-stream'
        res.setHeader('Content-Type', ct)
        res.setHeader('Content-Length', String(stat.size))
        res.setHeader('Cache-Control', 'no-cache')
        createReadStream(fsPath).pipe(res)
      })
    },
  }
}

const apiTarget =
  process.env.VITE_KOKORO_SERVER ||
  `http://127.0.0.1:${process.env.API_PORT || process.env.PORT || 3101}`

const apiProxy = {
  '/api': {
    target: apiTarget,
    changeOrigin: true,
    // Keep SSE streams (/api/jobs/:id/events) and large downloads open indefinitely.
    timeout: 0,
    proxyTimeout: 0,
  },
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    serveOrtInDev(),
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // Include static assets in the precache manifest
      includeAssets: ['icon.svg', 'manifest.json'],
      manifest: {
        name: 'Auditory Architect',
        short_name: 'Auditory',
        description: 'Local PDF-to-audio reader powered by Kokoro-82M neural voices — no cloud, no accounts.',
        start_url: '/',
        display: 'standalone',
        orientation: 'portrait',
        theme_color: '#575f75',
        background_color: '#faf8fe',
        icons: [
          {
            src: '/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
        categories: ['books', 'education', 'productivity'],
      },
      workbox: {
        // Cache the app shell (JS/CSS/HTML) so it loads offline.
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        navigateFallback: 'index.html',
        // transformers.js + ORT pushes our main bundle above Workbox's
        // 2 MiB default. Raise to 12 MiB so the app-shell precache still
        // includes the JS bundle for offline use. WASM files are served
        // via runtimeCaching on first use rather than precached.
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
        runtimeCaching: [
          {
            // Google Fonts — cache on first use so the UI looks right offline
            urlPattern: /^https:\/\/fonts\.(googleapis|gstatic)\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts',
              expiration: { maxEntries: 20, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
      // Dev mode: show the SW in development so you can test install prompts
      devOptions: {
        enabled: true,
        type: 'module',
      },
    }),
  ],
  // No cross-origin-isolation headers — they block Google Fonts' icon files
  // and WebGPU works fine without them. WASM falls back to single-threaded,
  // which is still fast enough in practice for sentence-sized TTS.
  //
  // Non-default port: the user commonly has 5173 in use. 5174 keeps us
  // out of their way. Override with `vite --port NNNN` if needed.
  // `host: true` binds 0.0.0.0 so phones on the same Wi-Fi can open the LAN URL
  // shown in Settings, and `/api` proxies to the local Node TTS server so the
  // phone never hits `localhost:3101`.
  server: {
    host: true,
    port: 5174,
    strictPort: false,
    proxy: apiProxy,
  },
  preview: {
    host: true,
    port: 5174,
    proxy: apiProxy,
  },
})
