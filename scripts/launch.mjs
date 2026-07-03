#!/usr/bin/env node
/**
 * One-command launcher for Auditory Architect.
 *
 * This script is invoked by the double-clickable starters (Start-Mac.command /
 * Start-Windows.bat) and by `npm start`. By the time it runs, a working Node is
 * already on PATH — the platform starters guarantee that. Its job is the rest:
 *
 *   1. Install frontend + backend deps (npm, with flags that dodge this repo's
 *      pnpm/ERESOLVE and sharp-source-build pitfalls — see ensureDeps).
 *   2. Materialise the Kokoro model: the weights ship as Git LFS pointers, so if
 *      git-lfs wasn't run we fetch the real files from HuggingFace (see ensureModel).
 *   3. Boot the TTS backend (server/index.js) and the Vite frontend together.
 *   4. Wait for the frontend to report its URL, then open it in the browser.
 *
 * Ctrl+C (or closing the window) tears both child processes down cleanly.
 *
 * Only Node built-ins are used, so it runs under a bare `node` with no install.
 */

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import https from 'node:https'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const serverDir = join(root, 'server')
const isWin = process.platform === 'win32'

const FRONTEND_FALLBACK_URL = 'http://localhost:5174'

// ── pretty logging ──────────────────────────────────────────────────────────
const c = (code, s) => `\x1b[${code}m${s}\x1b[0m`
const step = (s) => console.log('\n' + c('1;36', '▶ ' + s))
const info = (s) => console.log(c('2', '  ' + s))
const warn = (s) => console.log(c('33', '! ' + s))
const ok = (s) => console.log(c('32', '✓ ' + s))

// ── resolve npm so we use the *same* Node that is running this script ─────────
// (the platform starters may put a portable Node 20 first on PATH).
function npmCli() {
  const execDir = dirname(process.execPath)
  const candidates = isWin
    ? [join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]
  return candidates.find(existsSync) || null
}

function runNpm(args, cwd) {
  return new Promise((resolve, reject) => {
    const cli = npmCli()
    const [cmd, finalArgs] = cli
      ? [process.execPath, [cli, ...args]]
      : [isWin ? 'npm.cmd' : 'npm', args]
    const child = spawn(cmd, finalArgs, {
      cwd,
      stdio: 'inherit',
      shell: !cli && isWin, // only need a shell if we fell back to npm.cmd
      env: process.env,
    })
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`npm ${args.join(' ')} exited with code ${code}`)),
    )
  })
}

// A dependency tree is "present" when its key runtime package is on disk.
const haveFrontendDeps = () => existsSync(join(root, 'node_modules', 'vite'))
const haveBackendDeps = () => existsSync(join(serverDir, 'node_modules', 'express'))

async function ensureDeps() {
  const force = process.argv.includes('--reinstall')

  // Why these flags:
  //   --legacy-peer-deps  this repo is managed with pnpm; npm's strict peer
  //                       resolver aborts on the eslint/typescript-eslint graph.
  //   --ignore-scripts    `sharp` (pulled in transitively by transformers, for
  //                       image ops this audio app never does) tries to compile
  //                       from source and fails — a known npm optional-dependency
  //                       bug skips its prebuilt binary. Skipping install scripts
  //                       sidesteps that build. The packages we DO need at runtime
  //                       (esbuild, onnxruntime-node) ship prebuilt binaries that
  //                       work without any postinstall step.
  if (force || !haveFrontendDeps()) {
    step('Installing app dependencies (first run can take a few minutes)…')
    await runNpm(['install', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], root)
    ok('App dependencies installed.')
  } else {
    info('App dependencies already present — skipping.')
  }

  if (force || !haveBackendDeps()) {
    step('Installing AI backend dependencies…')
    await runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], serverDir)
    ok('Backend dependencies installed.')
  } else {
    info('Backend dependencies already present — skipping.')
  }
}

// ── model weights (Git LFS pointers → real files from HuggingFace) ────────────
// The Kokoro model + voices live under public/models and are tracked with Git
// LFS. A clone made without git-lfs leaves tiny "pointer" text files behind, and
// the TTS workers then crash-loop with "Protobuf parsing failed". Rather than
// require users to install git-lfs, we detect pointers and download the real
// files straight from the HuggingFace repo they came from.
const MODELS_DIR = join(root, 'public', 'models')

// A Git LFS pointer is a <200 byte text file beginning with this version line.
function readPointer(file) {
  try {
    if (statSync(file).size > 1024) return null
    const head = readFileSync(file, 'utf8')
    if (!head.startsWith('version https://git-lfs')) return null
    const size = Number(head.match(/\bsize (\d+)/)?.[1] || 0)
    return { size }
  } catch {
    return null
  }
}

// public/models/<org>/<repo>/<path…> → https://huggingface.co/<org>/<repo>/resolve/main/<path…>
function huggingFaceUrl(file) {
  const rel = relative(MODELS_DIR, file).split(/[\\/]/)
  const [org, repo, ...rest] = rel
  return `https://huggingface.co/${org}/${repo}/resolve/main/${rest.join('/')}`
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'))
    https
      .get(url, { headers: { 'User-Agent': 'auditory-architect-launcher' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume()
          return resolve(download(res.headers.location, dest, redirects + 1))
        }
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`))
        }
        const total = Number(res.headers['content-length'] || 0)
        const tmp = dest + '.part'
        const out = createWriteStream(tmp)
        let got = 0
        let lastPct = -1
        res.on('data', (chunk) => {
          got += chunk.length
          if (total > 5_000_000) {
            const pct = Math.floor((got / total) * 100)
            if (pct !== lastPct && pct % 5 === 0) {
              lastPct = pct
              process.stdout.write(`\r  …${Math.round(got / 1e6)}MB / ${Math.round(total / 1e6)}MB (${pct}%)   `)
            }
          }
        })
        res.pipe(out)
        out.on('finish', () => out.close(() => {
          if (total) process.stdout.write('\n')
          // Guard against a silently truncated download writing a corrupt model.
          if (total && got !== total) {
            return reject(new Error(`incomplete download (${got}/${total} bytes)`))
          }
          renameSync(tmp, dest)
          resolve()
        }))
        out.on('error', reject)
      })
      .on('error', reject)
  })
}

async function ensureModel() {
  if (!existsSync(MODELS_DIR)) return // nothing to materialise (e.g. server-side download path)

  // Walk public/models for .onnx / .bin files that are still LFS pointers.
  const pending = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(onnx|bin)$/.test(entry.name)) {
        const ptr = readPointer(full)
        if (ptr) pending.push({ file: full, size: ptr.size })
      }
    }
  }
  walk(MODELS_DIR)

  if (pending.length === 0) {
    info('Model weights present — skipping download.')
    return
  }

  const totalMB = Math.round(pending.reduce((n, p) => n + p.size, 0) / 1e6)
  step(`Downloading the Kokoro model & voices (${pending.length} files, ~${totalMB}MB, one-time)…`)
  info('These ship via Git LFS; fetching the real files from HuggingFace instead.')

  for (const { file } of pending) {
    const label = relative(MODELS_DIR, file)
    process.stdout.write(c('2', `  • ${label}\n`))
    try {
      mkdirSync(dirname(file), { recursive: true })
      await download(huggingFaceUrl(file), file)
    } catch (err) {
      throw new Error(`Failed downloading ${label}: ${err.message}`)
    }
  }
  ok('Model weights downloaded.')
}

// ── open the default browser, cross-platform ─────────────────────────────────
function openBrowser(url) {
  const [cmd, args] = isWin
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]]
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).unref()
  } catch {
    warn(`Could not open the browser automatically — open ${url} yourself.`)
  }
}

// ── child processes ──────────────────────────────────────────────────────────
const children = []

function startBackend() {
  step('Starting the TTS backend…')
  info('First boot downloads the ~88MB Kokoro voice model — this can take 1–3 minutes.')
  const child = spawn(process.execPath, [join(serverDir, 'index.js')], {
    cwd: serverDir,
    stdio: 'inherit',
    env: { ...process.env, PORT: process.env.PORT || '3101' },
  })
  children.push(child)
}

function startFrontend(onUrl) {
  step('Starting the app…')
  const cli = npmCli()
  const [cmd, args] = cli
    ? [process.execPath, [cli, 'run', 'dev:web']]
    : [isWin ? 'npm.cmd' : 'npm', ['run', 'dev:web']]
  const child = spawn(cmd, args, {
    cwd: root,
    stdio: ['inherit', 'pipe', 'inherit'],
    shell: !cli && isWin,
    env: process.env,
  })
  children.push(child)

  let opened = false
  child.stdout.on('data', (buf) => {
    const text = buf.toString()
    process.stdout.write(text) // keep Vite's own output visible
    if (opened) return
    const m = text.match(/Local:\s+(https?:\/\/\S+)/)
    if (m) {
      opened = true
      onUrl(m[1].replace(/\/$/, ''))
    }
  })

  // Safety net: if we never parse a URL, open the expected one anyway.
  setTimeout(() => {
    if (!opened) {
      opened = true
      onUrl(FRONTEND_FALLBACK_URL)
    }
  }, 20000)
}

function shutdown() {
  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill(isWin ? undefined : 'SIGTERM')
      } catch {
        /* already gone */
      }
    }
  }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// ── main ─────────────────────────────────────────────────────────────────────
;(async () => {
  console.log(c('1;35', '\n  Auditory Architect — launcher'))
  info(`Node ${process.version} · ${process.platform}/${process.arch}`)

  // If we're on an untested Node (native deps like `sharp` fail to build on
  // bleeding-edge releases), hand off to the platform starter, which fetches a
  // portable Node 20 LTS and re-invokes us. AR_BOOTSTRAPPED guards against loops:
  // the starters set it before calling us, so the second pass proceeds normally.
  const major = Number(process.versions.node.split('.')[0])
  if (![18, 20, 22].includes(major) && !process.env.AR_BOOTSTRAPPED) {
    warn(`Node ${process.version} is untested here (CI uses Node 20) — switching to a known-good Node…`)
    const [cmd, args] = isWin
      ? ['cmd', ['/c', join(root, 'Start-Windows.bat'), ...process.argv.slice(2)]]
      : ['bash', [join(root, 'start.sh'), ...process.argv.slice(2)]]
    const child = spawn(cmd, args, { cwd: root, stdio: 'inherit', env: process.env })
    child.on('exit', (code) => process.exit(code ?? 0))
    child.on('error', (err) => {
      warn(`Could not launch the platform starter (${err.message}). Continuing on Node ${process.version} — install may fail.`)
      void continueBoot()
    })
    return
  }

  await continueBoot()
})()

async function continueBoot() {

  try {
    await ensureDeps()
  } catch (err) {
    console.error('\n' + c('31', '✗ Dependency installation failed:'))
    console.error('  ' + err.message)
    console.error(c('2', '  Try deleting node_modules and re-running, or run with --reinstall.'))
    process.exit(1)
  }

  try {
    await ensureModel()
  } catch (err) {
    console.error('\n' + c('31', '✗ Could not fetch the model weights:'))
    console.error('  ' + err.message)
    console.error(c('2', '  Check your internet connection and re-run. (Or install git-lfs and run `git lfs pull`.)'))
    process.exit(1)
  }

  startBackend()
  startFrontend((url) => {
    console.log('\n' + c('1;32', `✓ Auditory Architect is ready → ${url}`))
    console.log(c('2', '  Opening it in your browser… (press Ctrl+C here to stop everything)'))
    openBrowser(url)
  })
};
