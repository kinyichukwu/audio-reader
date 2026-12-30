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
- **Fast, installable PWA** — browser ONNX / `transformers.js` and `jszip` are lazy-loaded so the initial app bundle stays lean (**~226 kB gzip**).

---

## Narration and audiobook export

1. **Import a PDF or EPUB.** The reader keeps selectable PDF text and looks for scanned pages without a usable text layer. When a local OCR engine is available, it reads those pages one at a time. Import progress shows the page being processed. Cancel stops the import. Warnings identify partial results.
2. **Tune pronunciation in Settings → Pronunciation dictionary.** Enter a word or phrase and a spoken spelling. For example, enter `SQL` and `sequel`, choose **Match case** if desired, then use **Listen** before saving. Rules apply once per match, with the longest whole phrase first. Up to 250 rules are stored in this browser. They affect live speech and new exports while leaving the source, highlights and search unchanged.
3. **Listen in the reader.** Web Audio schedules up to three passages in order. Highlighting follows playback, and a normal pause preserves the offset inside the current sentence for this session. Changing the voice, pronunciation or speed restarts the current sentence. Reloads resume at sentence granularity. Slow synthesis can still cause buffering.
4. **Export the whole book or a chapter.** On small screens, expand **Export audiobook**. In Auto mode with a local server and ffmpeg, choose M4B, MP3 or WAV. Browser-only mode creates WAV. The format is saved for the next export, and each job keeps the selection it started with.
5. **Revisit Audio Jobs.** Listen or download another format without synthesizing the book again. Use **Retry failed sections** to fill gaps in a partial job. An incomplete job never produces an M4B. For books with multiple chapters the player includes chapter navigation and an end-of-chapter sleep timer.

M4B uses continuous 64 kbps mono AAC with chapter markers derived from the rendered samples, including the 150 ms pauses between packed chunks. It embeds the source thumbnail when available. A book without a table of contents receives a single track. The server creates M4B on demand, shows encoding progress and caches the result. Legacy jobs without chapter data need a new export from the document to recover chapter markers. MP3 remains the podcast format. For jobs with at least 32 chunks the server can encode ready MP3 slices while speech synthesis continues.

### Offline requirements

- **OCR** needs the companion server. On macOS it prefers Apple Vision with the Command Line Tools installed. The helper compiles on first use. The fallback on any supported host is a local `tesseract` executable with English language data. Scanned page images travel to the configured server in memory. Only extracted text and normal library data, including the cover thumbnail, persist. OCR quality depends on scan quality. Check the result before exporting.
- **Browser narration** can run without the companion server. First open the PWA over HTTPS or localhost and play the desired voice in Browser mode while connected. Allow the service worker to install and cache its runtime. The browser must retain the model and voice caches. A first-time voice or an evicted cache needs access to the app again. Long WAV files still require enough device storage. Split very large books into chapters before the 4 GiB WAV limit.
- **Server exports** use the local Kokoro workers or macOS Fast when available. Install ffmpeg with AAC and MP3 encoding support for compressed downloads. Settings shows the detected OCR engine. Use `HOST=127.0.0.1` for a machine-only server. With the default LAN binding, keep the server on a trusted network.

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
| `MLX_BATCH_SIZE` | `2` | Group similar-length background requests on supported MLX installations. Use `0` for stock inference, `1` for accelerated single requests, `2`–`4` for batching |
| `MLX_INFLIGHT` | `max(2, 2 × MLX_BATCH_SIZE)` | Requests kept in flight to the Metal worker, range 1–16 |
| `OCR_ENGINE` | `auto` | `auto`, `vision`, `tesseract` or `off` |
| `HOST` | All interfaces | Optional bind address for the companion server |
| `MLX_CLEAR_CACHE_EVERY` | `32` | Chunks between `mx.clear_cache()` calls |
| `DISABLE_MLX` | `0` | Set `1` to disable the MLX Metal GPU worker |

Run the built-in benchmark against a running server:

```bash
npm run bench
```

On Apple Silicon the accelerated worker supports `mlx-audio==0.6.12` with the default `mlx-community/Kokoro-82M-bf16` model. Incompatible versions, other models and failed batches fall back to stock inference. Live speech has priority. The vocoder runs on each unpadded utterance to preserve timing.

With the MLX environment and benchmark voices already cached, run a repeatable offline comparison of seeded waveform correlation, predicted durations and warmed inference time. This benchmark excludes startup, text preprocessing and encoding.

```bash
server/.venv/bin/python -B server/benchmark_mlx.py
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
    ├─ server/m4b.js               chapter packing, sample timing and M4B metadata
    ├─ server/encoder.js           bounded PCM input and ffmpeg cancellation
    ├─ server/ocr-router.js        local Vision / Tesseract page recognition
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
npx tsc -b                      # Type-check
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
- [x] Length-bucketed GPU batching on supported MLX installations
- [x] M4B audiobook export with embedded chapter markers and cover art
- [x] Rolling slice-by-slice `ffmpeg` MP3 encoding during synthesis
- [x] Pronunciation dictionary and local scanned-PDF OCR
- [x] Scheduled playback, mid-sentence pause and chapter navigation

### Possible next steps
- [ ] Optional Turbo neural tier (Piper / KittenTTS) between Kokoro and macOS `say`
- [ ] iOS Shortcut / Browser Extension ("Send article to Auditory")

---

## License

MIT
