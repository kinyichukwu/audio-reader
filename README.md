# Auditory Architect

A local, privacy-first document-to-audio reader. Upload PDFs, EPUBs, web article URLs, or pasted text and listen with **Kokoro-82M** neural voices — on your computer or streamed to your phone over LAN / Tailscale. No cloud, no accounts, no data leaves your network.

[![CI](https://github.com/kinyichukwu/audio-reader/actions/workflows/ci.yml/badge.svg)](https://github.com/kinyichukwu/audio-reader/actions/workflows/ci.yml) ![Status](https://img.shields.io/badge/status-active-brightgreen) ![Local](https://img.shields.io/badge/runs-100%25%20locally-blue) ![PWA](https://img.shields.io/badge/PWA-installable-purple)

---

## Features

- **Smart PDF cleanup & chapters** — Y-coordinate line grouping, column-aware ordering, repeated header/footer & page-number stripping, line-wrap de-hyphenation, real paragraph breaks, and `pdf.getOutline()` chapter drawer with jump & per-chapter audio export.
- **EPUB, Web Article URL & Paste Text** — lazy `jszip` EPUB extraction with native chapters, Paste Text modal, and SSRF-hardened `POST /api/ingest-url` using `@mozilla/readability` + `linkedom`.
- **28 Kokoro-82M neural voices** — 5 Premium flagship voices (*Heart, Bella, Michael, Emma, Fable*) with native **pitch-preserved speed** (`0.5×`–`2.5×`) across browser, Node ONNX workers, and Apple Silicon MLX GPU, plus per-voice preview buttons in Settings.
- **Hybrid GPU + CPU backend (with optional macOS Fast mode)** — pipelined **Apple Silicon MLX Metal GPU** worker (`server/mlx-worker.py`) alongside P-core-tuned ONNX Runtime CPU workers and parallel `ffmpeg` MP3 encoding.
- **Private Podcast RSS feed & in-app Audiobook Player** — `/api/podcast.xml` exposes finished books to Apple Podcasts / Overcast / Pocket Casts over LAN or Tailscale. Completed jobs also play inline with byte-range (`206`) streaming, saved position, `±15s` skip, pitch-preserved speed, and a **Sleep Timer** (`15m` / `30m` / `45m` / End of track).
- **Mac ↔ Phone shared library & persistence** — file-backed atomic store (`server/data/`) persists documents, reading positions, annotations, completed MP3s, and supports true **mid-book restart resume** by skipping already-rendered `chunk-*.pcm` files on disk.
- **Everyday reading polish** — Light / Dark / Sepia themes, synced sentence **Bookmarks, Highlights & Notes** with Markdown export, offline TF-IDF **Key Passages** summary, rolling export ETA + completion notifications, paginated Reader (120 sentences/page), and desktop keyboard shortcuts (`Space`, `←`/`→`, `[`/`]`, `/`).
- **Fast, installable PWA** — browser ONNX / `transformers.js` and `jszip` are lazy-loaded so the initial app bundle stays lean (**~214 kB gzip**).

---

## Quick start

```bash
git clone https://github.com/kinyichukwu/audio-reader.git
cd audio-reader
```

| Mode | Command | Best for |
|------|---------|----------|
| **One-click launcher** | Double-click `Start-Mac.command` / `Start-Windows.bat` (or `npm start`) | First-time setup & desktop dev |
| **Single-port production** | `npm run serve:app` | Mac + Phone over LAN / Tailscale (`http://<ip>:3101`) |
| **Dev mode** | `npm run dev` | Hot-reloading Vite (`:5174` with `/api` proxy) + Node API (`:3101`) |

> **Use `git clone`, not GitHub's "Download ZIP."** ZIP downloads quarantine scripts on macOS and strip executable bits.
>
> First run downloads dependencies and materialises the Kokoro model weights (~107 MB) if `git-lfs` isn't installed. After that, everything runs offline.

---

## Running on Your Phone

1. Start the single-port server on your computer:
   ```bash
   npm run serve:app
   ```
2. Open **Settings → Open on another device** and scan the QR code (or open the `http://<your-mac-ip>:3101` URL printed in the terminal).
3. Your library, reading positions, bookmarks/notes, and finished MP3 audiobooks sync automatically between your computer and phone.
4. **Podcast app sync:** Copy the RSS URL from Settings (`/api/podcast.xml`) and add it to **Apple Podcasts**, **Overcast**, or **Pocket Casts**.
5. **Away from home + full HTTPS PWA install:** Expose port `3101` privately with [Tailscale](https://tailscale.com):
   ```bash
   tailscale serve 3101
   ```
   Then install the app to your Home Screen from Safari (iOS) or Chrome (Android).

---

## Performance Tuning & Benchmarking

Kokoro inference already runs in native **C++ (ONNX Runtime)** and **Apple Silicon Metal GPU kernels (MLX)**, and MP3 encoding runs in native **C (`ffmpeg` / `libmp3lame`)** — Node only orchestrates queues and HTTP.

You can tune the server with environment variables:

| Env var | Default | What it does |
|---------|---------|--------------|
| `PORT` | `3101` | HTTP port for both `/api/*` and built `dist/` |
| `DATA_DIR` | `./server/data` | Location for persisted library, annotations, jobs & MP3s |
| `WORKER_COUNT` | P-cores when MLX is present (`4` on M4), else `min(10, CPUs)` | CPU ONNX worker processes (`0` = pure MLX GPU) |
| `JOB_CHUNK_CHARS` | `420` | Max characters packed per Kokoro chunk (chunk 0 stays 1 sentence) |
| `MLX_KOKORO_MODEL` | `mlx-community/Kokoro-82M-bf16` | Override with `mlx-community/Kokoro-82M-8bit` for lower memory bandwidth |
| `MLX_INFLIGHT` | `2` | Pipelined requests kept in flight to `mlx-worker.py` (CPU phonemize overlaps Metal GPU) |
| `MLX_CLEAR_CACHE_EVERY` | `32` | Chunks between `mx.clear_cache()` calls |
| `DISABLE_MLX` | `0` | Set `1` to disable the MLX Metal GPU worker |

Run the built-in benchmark against a running server:

```bash
npm run bench
```

---

## Architecture

```
Browser / Phone PWA (React + Vite + lazy pdf.js / jszip / kokoro-js)
    │  same-origin /api/* (Int16 PCM live audio, gzip JSON/RSS, 206 Range MP3)
    ▼
Node.js Express Server (server/index.js, port 3101)
    ├─ server/config.js             env, P-core detection, voice roster, preflight
    ├─ server/worker-pool.js        priority + bulk queues, auto-respawn
    │   ├─ server/mlx-worker.py     3-stage Apple Silicon Metal GPU Kokoro pipeline
    │   └─ server/tts-worker.js     forked ONNX Runtime CPU workers (direct disk I/O)
    ├─ server/fast-tts.js           optional macOS `say` + parallel ffmpeg MP3 assembly
    ├─ server/jobs-service.js       background jobs, SSE, byte-range stream, resume
    ├─ server/store.js              atomic JSON persistence + in-memory library cache
    ├─ server/library-router.js     /api/library sync
    ├─ server/annotations-router.js /api/annotations sync
    ├─ server/podcast-router.js     /api/podcast.xml RSS 2.0 feed
    └─ server/ingest-router.js      SSRF-hardened /api/ingest-url (Readability)
```

---

## Voice Roster (28 Kokoro-v1.0 voices)

**Premium flagships:** `af_heart` (Heart · US warm female), `af_bella` (Bella · US expressive female), `am_michael` (Michael · US natural male), `bf_emma` (Emma · UK refined female), `bm_fable` (Fable · UK narrator male).

All 28 American & British voices (`af_*`, `am_*`, `bf_*`, `bm_*`) ship locally under `public/models/` and can be previewed directly inside **Settings → Voice Preferences**.

---

## Keyboard Shortcuts (Desktop Reader)

| Key | Action |
|-----|--------|
| `Space` | Play / pause |
| `←` / `→` | Previous / next sentence |
| `[` / `]` | Decrease / increase speed |
| `/` | Open in-book search |

---

## Development & Verification

```bash
npx eslint . --max-warnings 0   # Lint (0 errors, 0 warnings)
npx tsc --noEmit                # Type-check
npm test                        # Vitest suite (frontend + server)
npm run build                   # Production build + PWA service worker
```

---

## Troubleshooting

- **"Worker pool is still warming"** — Wait for the MLX or CPU worker ready log in the server terminal.
- **No sound / model load errors with `Protobuf parsing failed`** — The Git LFS model pointers under `public/models/` weren't materialised. Run `npm start` (auto-downloads from HuggingFace) or `git lfs pull`.
- **Can't install PWA on iPhone** — Use **Safari** (`Share → Add to Home Screen`) over HTTPS (e.g. `tailscale serve 3101`).
- **Port already in use** — Override with `PORT=3201 npm run serve:app` (or set `VITE_KOKORO_SERVER=http://localhost:3201` in split-origin setups).

---

## Roadmap

- [x] Installable PWA (iOS, Android, desktop)
- [x] Smart PDF cleanup (headers/footers, de-hyphenation, paragraphs) & outline chapters
- [x] EPUB upload, Web Article URL (`Readability`) & Paste Text ingestion
- [x] Pitch-preserved native Kokoro speed (`0.5×`–`2.5×`)
- [x] Apple Silicon MLX Metal GPU 3-stage pipeline + P-core CPU worker tuning
- [x] Private Podcast RSS feed (`/api/podcast.xml`) + in-app Audiobook Player & Sleep Timer
- [x] Mac ↔ Phone shared library, annotations & mid-book server restart resume
- [x] Light / Dark / Sepia themes, 28-voice previews, export ETA & keyboard shortcuts
- [x] Lazy-loaded browser ONNX / `transformers.js` & paginated Reader
- [x] Key Passages offline TF-IDF summary

### Possible next steps
- [ ] Length-bucketed GPU batching on MLX for even faster full-book Kokoro exports
- [ ] M4B audiobook export with embedded chapter markers & cover art
- [ ] Rolling slice-by-slice `ffmpeg` MP3 encoding during synthesis
- [ ] Optional Turbo neural tier (Piper / KittenTTS) between Kokoro and macOS `say`
- [ ] iOS Shortcut / Browser Extension ("Send article to Auditory")
- [ ] Custom pronunciation dictionary & scanned-PDF OCR fallback

---

## License

MIT
