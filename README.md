# Auditory Architect

A local, privacy-first PDF-to-audio reader. Upload any PDF and it gets converted to natural-sounding speech using the Kokoro AI model — entirely on your own machine. No cloud, no accounts, no data leaves your device.

![Dashboard](https://img.shields.io/badge/status-active-brightgreen) ![Local](https://img.shields.io/badge/runs-100%25%20locally-blue)

---

## Features

- 📄 **PDF upload** — drag & drop or click to upload
- 🔊 **AI narration** — Kokoro 82M TTS model, multiple voices
- 📚 **In-session library** — thumbnails, progress tracking, resume playback
- ⚡ **Speed control** — 1x / 1.25x / 1.5x / 2x with pitch preservation (no chipmunk effect)
- 📱 **Mobile-friendly** — works in any browser, designed for phone use
- 🔒 **Fully local** — model runs on your CPU/GPU via ONNX Runtime

---

## Requirements

| Tool | Version |
|------|---------|
| [Node.js](https://nodejs.org) | 18 or higher |
| npm | comes with Node.js |

> **First run needs internet** — the Kokoro model (~88MB) is downloaded automatically from HuggingFace and cached locally inside `server/models/`. After that, the app works fully offline.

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
├── index.html
├── tailwind.config.js
└── vite.config.ts        # Proxies /api → localhost:3001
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
> Check the server terminal is running and shows the ready message. The frontend at `localhost:5173` proxies audio requests to `localhost:3001` — both must be running.

**First boot is very slow**
> The 88MB model is downloading from HuggingFace. This only happens once. Check your internet connection if it stalls for more than 5 minutes.

**Port already in use**
> If `3001` is taken, edit `server/index.js` (change `const PORT = 3001`) and `vite.config.ts` (update the proxy target) to match.

---

## Roadmap

- [ ] IndexedDB persistence — library survives page reloads
- [ ] Client-side TTS via WebGPU — eliminate the Node server entirely
- [ ] PWA / installable home-screen app
- [ ] Local AI summaries per chapter

---

## License

MIT
