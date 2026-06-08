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

## Quick start — just run it

**You don't need to install anything first.** Grab the project, then:

| Your computer | What to do |
|---------------|-----------|
| **macOS** | Double-click **`Start-Mac.command`** in Finder |
| **Windows** | Double-click **`Start-Windows.bat`** |
| **Any system, from a terminal** | Run `npm start` (or `./start.sh` on macOS/Linux) |

That's it. The launcher will, automatically:

1. **Get Node.js** — if you don't have a compatible Node, it downloads a self-contained copy into a local `.runtime/` folder (no admin password, nothing installed system-wide).
2. **Install dependencies** — both the app and the AI backend.
3. **Start everything** — the TTS backend and the web app together.
4. **Open your browser** at the app automatically.

> **First run needs internet and takes a few minutes** — it installs packages and downloads the Kokoro model + voices (~107MB), which cache locally. After that, startup is quick and the app works offline (audio generation still needs the local backend running).
>
> Leave the terminal/console window open while you use the app. Press **Ctrl+C** in it (or close it) to stop everything.

<details>
<summary><strong>macOS: "cannot be opened because it is from an unidentified developer"</strong></summary>

The first time, macOS may block the double-click. Either **right-click `Start-Mac.command` → Open → Open**, or run once in Terminal:

```bash
chmod +x Start-Mac.command start.sh
```
</details>

---

## Requirements

Nothing — the launcher handles Node for you. If you'd rather use your own install, you need:

| Tool | Version |
|------|---------|
| [Node.js](https://nodejs.org) | 18, 20, or 22 (20 LTS recommended) |
| npm | comes with Node.js |

> Newer/odd-numbered Node releases (e.g. 21, 23, 25, 26) are untested and can fail to install some native packages. The launchers sidestep this by fetching Node 20 LTS when your system Node isn't a tested version.

---

## Running it manually

Prefer to drive it yourself? The app has two parts: the **AI backend** (TTS server, port `3101`) and the **frontend** (React UI, port `5174`).

> **Note:** plain `npm install` can fail here for two reasons — this repo is managed with **pnpm** (npm's strict resolver throws `ERESOLVE`), and a transitive `sharp` dependency tries to compile from source on some setups. The flags below avoid both. The `npm start` launcher already does the right thing automatically.

### 1. Install dependencies

```bash
npm install --legacy-peer-deps --ignore-scripts        # app
npm install --prefix server --ignore-scripts           # AI backend
```

`--ignore-scripts` skips the `sharp` source build (this app never uses image features); the packages that matter — `esbuild`, `onnxruntime-node` — ship prebuilt binaries that work without it. If you have pnpm, `pnpm install` works without any flags.

### 2. Start the TTS backend

```bash
cd server
node index.js
```

**First boot takes 1–3 minutes** — it downloads and caches the Kokoro model (~88MB) from HuggingFace. You'll see the workers print `Model completely loaded!` once it's ready. Subsequent boots are instant.

### 3. Start the frontend

In a **second terminal**:

```bash
npm run dev
```

Then open **http://localhost:5174** in your browser.

---

## Installing as an App (PWA)

Auditory Architect is a Progressive Web App — you can install it on any device and it behaves like a native app (full screen, home-screen icon, no browser chrome).

### iPhone / iPad (iOS 16.4+)
1. Open `http://localhost:5174` in **Safari**
2. Tap the **Share** button (box with arrow)
3. Tap **Add to Home Screen**
4. Tap **Add** — the app appears on your home screen

### Android (Chrome)
1. Open `http://localhost:5174` in **Chrome**
2. Tap the **⋮ menu** (top right)
3. Tap **Add to Home screen** or **Install app**
4. Tap **Install**

### Desktop (Chrome / Edge)
1. Open `http://localhost:5174`
2. Click the **install icon** (⊕) in the address bar
3. Click **Install**

> **Note:** The device running the app must be able to reach the machine running the server on port 3101. On the same computer this is automatic (`localhost`). To use it from another device on your network, replace `localhost` with your computer's local IP address (e.g. `192.168.x.x:5174`) and start the server with `node index.js` — no other changes needed.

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

The frontend sends generation requests to the backend at `localhost:3101`. The model runs on your machine using ONNX Runtime — no GPU required, though it will use one if available.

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
└── vite.config.ts        # Dev server (port 5174) + PWA config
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
> Check the server terminal is running and shows the ready message. The frontend sends audio requests to `localhost:3101` — both processes must be running.

**First boot is very slow**
> The ~107MB model + voices are downloading from HuggingFace. This only happens once. Check your internet connection if it stalls for more than 5 minutes.

**Workers crash-loop with `Protobuf parsing failed` / `Load model … failed`**
> The model weights ship via **Git LFS** and weren't materialised on clone (the `.onnx`/`.bin` files are tiny pointer files). The `npm start` launcher auto-detects this and downloads the real files from HuggingFace — just run it. To fix it by hand instead, install [git-lfs](https://git-lfs.com) and run `git lfs pull`.

**Can't install as PWA on iPhone**
> Must use Safari — Chrome and Firefox on iOS don't support PWA installation.

**App installed but audio doesn't work on my phone**
> The phone needs to reach your computer's local server. Make sure both are on the same Wi-Fi network and start the frontend with `npm run dev -- --host` to expose it on your local IP.

**Port already in use**
> The backend honours a `PORT` env var (default `3101`) — e.g. `PORT=3201 node index.js`, and point the frontend at it with `VITE_KOKORO_SERVER=http://localhost:3201`. The frontend's own port (default `5174`) can be changed with `npm run dev -- --port 5180`.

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
