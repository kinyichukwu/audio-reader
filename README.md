# Auditory Architect

A local, privacy-first PDF-to-audio reader. Upload any PDF and it gets converted to natural-sounding speech using the Kokoro AI model — entirely on your own machine. No cloud, no accounts, no data leaves your device.

[![CI](https://github.com/kinyichukwu/audio-reader/actions/workflows/ci.yml/badge.svg)](https://github.com/kinyichukwu/audio-reader/actions/workflows/ci.yml) ![Status](https://img.shields.io/badge/status-active-brightgreen) ![Local](https://img.shields.io/badge/runs-100%25%20locally-blue) ![PWA](https://img.shields.io/badge/PWA-installable-purple)

---

## Features

- 📄 **PDF upload** — drag & drop or click to upload
- 🔊 **AI narration** — Kokoro 82M TTS model, multiple voices
- 📚 **In-session library** — thumbnails, progress tracking, resume playback
- ⚡ **Speed control** — 1x / 1.25x / 1.5x / 2x with pitch preservation (no chipmunk effect)
- 📱 **Installable PWA** — add to home screen on iOS and Android, works like a native app
- 🔒 **Fully local** — model runs on your CPU/GPU via ONNX Runtime

---

## Requirements

| Tool | Version |
|------|---------|
| [Node.js](https://nodejs.org) | 18 or higher |
| npm | comes with Node.js |

> **First run needs internet** — the Kokoro model (~88MB) downloads automatically from HuggingFace and caches in `server/models/`. After that the app and all fonts work fully offline.

---

## Setup & Running

The app has two parts that both need to run: the **AI backend** (TTS server) and the **frontend** (React UI).

### 1. Clone the repo

```bash
git clone <your-repo-url>
cd audio-reader
```

### 2. Install frontend dependencies

```bash
npm install
```

### 3. Install backend dependencies

```bash
cd server
npm install
cd ..
```

### 4. Start the TTS backend

Open a terminal and run:

```bash
cd server
node index.js
```

**First boot takes 1–3 minutes** — it downloads and caches the Kokoro model (~88MB) from HuggingFace. You'll see this when it's ready:

```
========================================
🚀 TTS Backend Streaming Cluster
Booting 3 isolated Kokoro AI Worker Processes
Listening on http://localhost:3001
========================================
[Worker 12345] Model completely loaded!
[Worker 12346] Model completely loaded!
[Worker 12347] Model completely loaded!
```

Subsequent boots are instant — the model loads from the local cache.

### 5. Start the frontend

Open a **second terminal** and run:

```bash
npm run dev
```

Then open **http://localhost:5173** in your browser.

---

## Installing as an App (PWA)

Auditory Architect is a Progressive Web App — you can install it on any device and it behaves like a native app (full screen, home-screen icon, no browser chrome).

### iPhone / iPad (iOS 16.4+)
1. Open `http://localhost:5173` in **Safari**
2. Tap the **Share** button (box with arrow)
3. Tap **Add to Home Screen**
4. Tap **Add** — the app appears on your home screen

### Android (Chrome)
1. Open `http://localhost:5173` in **Chrome**
2. Tap the **⋮ menu** (top right)
3. Tap **Add to Home screen** or **Install app**
4. Tap **Install**

### Desktop (Chrome / Edge)
1. Open `http://localhost:5173`
2. Click the **install icon** (⊕) in the address bar
3. Click **Install**

> **Note:** The device running the app must be able to reach the machine running the server on port 3001. On the same computer this is automatic (`localhost`). To use it from another device on your network, replace `localhost` with your computer's local IP address (e.g. `192.168.x.x:5173`) and start the server with `node index.js` — no other changes needed.

---

## How it works

```
Browser (React + PDF.js)
    │
    ├─ Extracts text from PDF locally via PDF.js
    │
    └─ Sends sentences to TTS backend
            │
            └─ Node.js server (3 parallel workers)
                    │
                    └─ Kokoro 82M ONNX model
                            │
                            └─ Returns raw audio → browser plays it
```

The frontend proxies `/api/generate` requests to `localhost:3001`. The model runs on your machine using ONNX Runtime — no GPU required, though it will use one if available.

A service worker precaches all app assets (JS, CSS, fonts) so the UI loads instantly and offline. Audio generation still requires the local server to be running.

---

## Project Structure

```
audio-reader/
├── src/                  # React frontend
│   ├── App.tsx           # Main app (all views + audio engine)
│   └── index.css         # Design system styles
├── server/               # TTS backend
│   ├── index.js          # Express server with 3-worker cluster
│   ├── worker.js         # Individual TTS worker
│   └── models/           # ← Auto-downloaded, gitignored (88MB)
├── public/
│   ├── icon.svg          # App icon (all platforms)
│   └── manifest.json     # PWA manifest
├── index.html
├── tailwind.config.js
└── vite.config.ts        # Proxies /api → localhost:3001, configures PWA
```

---

## Available Voices

| ID | Name | Style |
|----|------|-------|
| `af_heart` | Aura | Warm, British, Narrative |
| `am_adam` | Atlas | Deep, American, Academic |
| `af_bella` | Bella | Soft, Expressive |
| `am_echo` | Caspian | Neutral, Analytical |

Switch voices in the **Settings** view or from the Audio Curator panel while reading.

---

## Troubleshooting

**"Model is still loading locally" when clicking play**
> The backend is still warming up. Wait for all 3 workers to print `Model completely loaded!` in the server terminal.

**Audio doesn't play / no sound**
> Check the server terminal is running and shows the ready message. The frontend proxies audio requests to `localhost:3001` — both processes must be running.

**First boot is very slow**
> The 88MB model is downloading from HuggingFace. This only happens once. Check your internet connection if it stalls for more than 5 minutes.

**Can't install as PWA on iPhone**
> Must use Safari — Chrome and Firefox on iOS don't support PWA installation.

**App installed but audio doesn't work on my phone**
> The phone needs to reach your computer's local server. Make sure both are on the same Wi-Fi network and start the frontend with `npm run dev -- --host` to expose it on your local IP.

**Port already in use**
> If `3001` is taken, edit `server/index.js` (change `const PORT = 3001`) and `vite.config.ts` (update the proxy target) to match.

---

## Roadmap

- [x] PWA — installable on iOS, Android, and desktop
- [x] Library persistence — IndexedDB-backed across refreshes
- [x] MP3 export — 10× smaller than WAV, encoded in-browser via lamejs
- [x] Voice-change race condition — generation-ID guards on all async cache writes
- [x] Streaming download — WAV streams to disk as synthesis progresses
- [x] QR code — scan from phone to open on any device on the same network
- [x] Job state machine tests — vitest suite with full state-transition coverage
- [x] WebGPU backend selector — choose server or in-browser engine from Settings
- [x] Key Passages — offline TF-IDF extractive summary panel in the reader

### Possible next steps
- [ ] Client-side TTS quality improvements (WebGPU fp16 vs q8 comparison)
- [ ] Bookmarks / highlights saved per document
- [ ] Chapter/heading detection for structured navigation
- [ ] Export to podcast feed (RSS + MP3)

---

## License

MIT
