import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // Include static assets in the precache manifest
      includeAssets: ['icon.svg', 'manifest.json'],
      manifest: {
        name: 'Auditory Architect',
        short_name: 'Auditory',
        description: 'Local PDF-to-audio reader powered by Kokoro AI — no cloud, no accounts.',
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
        // The TTS worker bundle is ~2.2 MB — raise the limit to cover it.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        navigateFallback: 'index.html',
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
          {
            // HuggingFace model files — NetworkFirst so updates are picked up,
            // but the cached copy works if the user is offline after first load.
            urlPattern: /^https:\/\/huggingface\.co\/.*/i,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'hf-models',
              expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 30 },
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
})
