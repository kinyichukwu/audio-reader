/**
 * src/jobs.ts — persistent background TTS job manager.
 *
 * Design at a glance
 * ------------------
 * A "job" is a whole-document synthesis run (PDF → WAV). IndexedDB is
 * the source of truth: everything the user started lives there, along
 * with the per-sentence PCM as it streams in from the server. The tab
 * can close, refresh, or crash — on next boot the store rehydrates and
 * any still-running jobs reconnect to the server's SSE feed and finish.
 *
 * Data model (IDB database `aa-jobs`)
 * -----------------------------------
 *   Store `jobs`       keyPath: id
 *     { id, serverJobId, title, voice, sentences[], sampleRate,
 *       totalSentences, completedCount, failedCount,
 *       status: 'running'|'paused'|'done'|'error'|'cancelled'|'interrupted',
 *       createdAt, finishedAt }
 *
 *   Store `pcm`        keyPath: [jobId, idx]
 *     { jobId, idx, pcm: ArrayBuffer }      — raw Float32 little-endian
 *
 * Why IndexedDB and not localStorage: localStorage has a 5 MB quota
 * shared across the origin and synchronous access. Our per-sentence
 * PCM is ~500 KB; a 300-sentence book is 150 MB. That only fits in IDB.
 *
 * Responsibilities
 * ----------------
 *   • createJob(opts)       — POST /api/jobs, persist, start driver.
 *   • resumeAll()           — on boot: rehydrate + reconnect active jobs.
 *   • pauseJob(id) / resumeJob(id) / cancelJob(id) / deleteJob(id)
 *   • assembleWav(id)       — stitch all PCM from IDB into a WAV Blob.
 *   • subscribe(cb)         — React hook callers get store snapshots.
 *
 * The server's per-sentence PCM is ephemeral (freed once all indices
 * have been drained). We fetch and write to IDB as progress events
 * arrive, so by the time a job reaches `done` all audio is already on
 * the client's disk. If the user refreshes mid-job and the server has
 * since finished, we back-fill by GET'ing every missing index (they're
 * still in server RAM because nothing has drained them yet).
 *
 * If the server has restarted and lost the job (GET returns 404), we
 * mark it 'interrupted' and surface a "Resume" action that re-creates
 * the job from the stored text — picking up from sentence 0 again.
 * We could skip already-completed sentences, but mixing PCM from two
 * different kokoro runs risks subtle prosody discontinuities, and the
 * happy path (server stays up) is by far the common case.
 */

import {
  encodeWavFromChunks,
  encodeWavStream,
  encodeMp3Stream,
  streamDownload,
  filenameFromPdfName,
} from './audio';
import { apiUrl, isJsonResponse } from './api';
import { createIdbClient, idbDeleteRange, idbReq } from './idb';

function clampJobSpeed(speed?: number): number {
  if (typeof speed !== 'number' || !Number.isFinite(speed)) return 1;
  return Math.min(2.5, Math.max(0.5, speed));
}

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type JobStatus =
  | 'running'       // actively synthesizing
  | 'paused'        // client stopped listening; server may still be running
  | 'done'          // all sentences completed (possibly some failures)
  | 'error'         // every sentence failed, or fatal error
  | 'cancelled'     // user deleted mid-flight
  | 'interrupted'   // server lost the job (restart) while client was away
  ;

export type JobEngine = 'auto' | 'fast' | 'kokoro';
export type AudioFormat = 'mp3' | 'wav' | 'm4b';

interface BookMetadata {
  chapters?: Array<{ title: string; startOffset: number }>;
  cover?: string;
  downloadFormat?: AudioFormat;
}

export interface JobRecord extends BookMetadata {
  /** Stable client-side id; also used as the IDB key. */
  id: string;
  /** Server's jobId. May differ if the job was re-created after 'interrupted'. */
  serverJobId: string;
  /** User-visible title (the PDF filename stem). */
  title: string;
  /** Voice id the job was started with. */
  voice: string;
  /** Native synthesis speed [0.5, 2.5]. */
  speed?: number;
  /** Synthesis engine used on the server ('fast' macOS native or 'kokoro'). */
  engine?: 'fast' | 'kokoro';
  /** When true, the server assembles & streams the final audio directly from disk. */
  serverDownload?: boolean;
  m4bAvailable?: boolean;
  /** Cumulative audio duration in seconds (reported by server progress events). */
  audioSeconds?: number;
  /** Rolling estimated seconds remaining while running. */
  etaSeconds?: number;
  /** Full per-sentence text in document order. */
  sentences: string[];
  /** Full raw text (joined, cleaned). Kept so we can re-start on interrupt. */
  text: string;
  sampleRate: number;
  totalSentences: number;
  completedCount: number;
  failedCount: number;
  status: JobStatus;
  /** ms epoch. */
  createdAt: number;
  /** ms epoch; null until terminal. */
  finishedAt: number | null;
  /** Original PDF filename — used to suggest a download filename. */
  pdfName: string;
}

export interface CreateJobOpts extends BookMetadata {
  text: string;
  voice: string;
  title: string;
  pdfName: string;
  engine?: JobEngine;
  speed?: number;
}

/** Format remaining seconds into a concise human-readable ETA label. */
export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `~${s}s left`;
  if (s < 3600) return `~${Math.ceil(s / 60)} min left`;
  const h = Math.floor(s / 3600);
  const m = Math.ceil((s % 3600) / 60);
  if (m >= 60) return `~${h + 1}h 0m left`;
  return `~${h}h ${m}m left`;
}

/** Compute rolling ETA (in seconds) for a running job once >= 2 chunks finish. */
export function computeJobEtaSeconds(job: JobRecord, now = Date.now()): number | undefined {
  if (job.status !== 'running') return undefined;
  if (job.completedCount < 2 || job.completedCount >= job.totalSentences) return undefined;
  if (typeof job.etaSeconds === 'number' && Number.isFinite(job.etaSeconds)) {
    return job.etaSeconds;
  }
  const elapsedSec = (now - job.createdAt) / 1000;
  if (elapsedSec <= 0) return undefined;
  const remaining = job.totalSentences - job.completedCount;
  return Math.max(1, Math.round((elapsedSec / job.completedCount) * remaining));
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const DB_NAME = 'aa-jobs';
const DB_VERSION = 1;
const STORE_JOBS = 'jobs';
const STORE_PCM = 'pcm';

/* ------------------------------------------------------------------ */
/* IndexedDB primitives                                                 */
/* ------------------------------------------------------------------ */

const db = createIdbClient(DB_NAME, DB_VERSION, (database) => {
  if (!database.objectStoreNames.contains(STORE_JOBS)) {
    database.createObjectStore(STORE_JOBS, { keyPath: 'id' });
  }
  if (!database.objectStoreNames.contains(STORE_PCM)) {
    // Composite key so we can .get([jobId, idx]) and range-delete a job.
    database.createObjectStore(STORE_PCM, { keyPath: ['jobId', 'idx'] });
  }
});

async function putJob(job: JobRecord): Promise<void> {
  await db.tx(STORE_JOBS, 'readwrite', (tx) => {
    tx.objectStore(STORE_JOBS).put(job);
  });
}

async function allJobs(): Promise<JobRecord[]> {
  return db.tx(STORE_JOBS, 'readonly', (tx) =>
    idbReq<JobRecord[]>(tx.objectStore(STORE_JOBS).getAll() as IDBRequest<JobRecord[]>),
  );
}

async function deleteJobRecord(id: string): Promise<void> {
  await db.tx([STORE_JOBS, STORE_PCM], 'readwrite', async (tx) => {
    tx.objectStore(STORE_JOBS).delete(id);
    const range = IDBKeyRange.bound([id, -Infinity], [id, Infinity]);
    await idbDeleteRange(tx.objectStore(STORE_PCM), range);
  });
}

async function putPcm(jobId: string, idx: number, pcm: ArrayBuffer): Promise<void> {
  await db.tx(STORE_PCM, 'readwrite', (tx) => {
    tx.objectStore(STORE_PCM).put({ jobId, idx, pcm });
  });
}

async function hasPcm(jobId: string, idx: number): Promise<boolean> {
  const hit = await db.tx(STORE_PCM, 'readonly', (tx) =>
    idbReq<IDBValidKey | undefined>(
      tx.objectStore(STORE_PCM).getKey([jobId, idx]) as IDBRequest<IDBValidKey | undefined>,
    ),
  );
  return !!hit;
}

async function getPcmAt(jobId: string, idx: number): Promise<Float32Array | null> {
  return db.tx(STORE_PCM, 'readonly', (tx) =>
    new Promise<Float32Array | null>((resolve, reject) => {
      const r = tx.objectStore(STORE_PCM).get([jobId, idx]);
      r.onsuccess = () => {
        const v = r.result as { pcm: ArrayBuffer } | undefined;
        if (!v) { resolve(null); return; }
        const aligned = new ArrayBuffer(v.pcm.byteLength);
        new Uint8Array(aligned).set(new Uint8Array(v.pcm));
        resolve(new Float32Array(aligned));
      };
      r.onerror = () => reject(r.error);
    }),
  );
}

async function getAllPcm(jobId: string): Promise<Float32Array[]> {
  return db.tx(STORE_PCM, 'readonly', (tx) => {
    const store = tx.objectStore(STORE_PCM);
    return new Promise<Float32Array[]>((resolve, reject) => {
      const range = IDBKeyRange.bound([jobId, -Infinity], [jobId, Infinity]);
      const out: Array<{ idx: number; buf: ArrayBuffer }> = [];
      const cur = store.openCursor(range);
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) {
          out.sort((a, b) => a.idx - b.idx);
          // Copy into a fresh aligned buffer so slicing results yield valid Float32.
          resolve(out.map(({ buf }) => {
            const aligned = new ArrayBuffer(buf.byteLength);
            new Uint8Array(aligned).set(new Uint8Array(buf));
            return new Float32Array(aligned);
          }));
          return;
        }
        const v = c.value as { idx: number; pcm: ArrayBuffer };
        out.push({ idx: v.idx, buf: v.pcm });
        c.continue();
      };
      cur.onerror = () => reject(cur.error);
    });
  });
}

/* ------------------------------------------------------------------ */
/* In-memory store + event bus                                          */
/* ------------------------------------------------------------------ */

type Listener = () => void;
const listeners = new Set<Listener>();
const cache = new Map<string, JobRecord>();

/** Per-job runtime state — never persisted. */
interface JobRuntime {
  eventSource: EventSource | null;
  /** Sentence indices we've dispatched a PCM GET for (in-flight). */
  inflight: Set<number>;
  /** Sentence indices already persisted to IDB in this session (avoids redundant hasPcm reads). */
  stored: Set<number>;
  /** True if the user paused: suppress dispatch + close SSE. */
  paused: boolean;
  /** Timestamp when the current active run/resume started (ms epoch). */
  runStartedAt?: number;
  /** Completed chunk count at `runStartedAt` for rolling ETA across resumes. */
  runStartCompleted?: number;
}
const runtime = new Map<string, JobRuntime>();

function ensureRuntime(id: string): JobRuntime {
  let r = runtime.get(id);
  if (!r) {
    r = { eventSource: null, inflight: new Set(), stored: new Set(), paused: false };
    runtime.set(id, r);
  }
  return r;
}

function notify() {
  for (const cb of listeners) { try { cb(); } catch {} }
}

/** Subscribe to any-job-changed. Returns unsubscribe. */
export function subscribe(cb: Listener): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Snapshot of all jobs (most-recent first). Stable reference between notify()s. */
export function listJobs(): JobRecord[] {
  return Array.from(cache.values()).sort((a, b) => b.createdAt - a.createdAt);
}

export function getJobSnapshot(id: string): JobRecord | undefined {
  return cache.get(id);
}

const lastPersistAt = new Map<string, number>();
const PERSIST_THROTTLE_MS = 2000;

async function saveAndNotify(job: JobRecord): Promise<void> {
  cache.set(job.id, job);
  lastPersistAt.set(job.id, Date.now());
  await putJob(job);
  notify();
}

/**
 * Update in-memory state + notify React immediately, but throttle IndexedDB
 * writes to at most once every 2s. Prevents writing the entire 1 MB+ JobRecord
 * (which includes full book text + sentences) on every single progress event.
 */
function saveThrottledAndNotify(job: JobRecord): void {
  cache.set(job.id, job);
  notify();
  const now = Date.now();
  const prev = lastPersistAt.get(job.id) ?? 0;
  if (now - prev >= PERSIST_THROTTLE_MS) {
    lastPersistAt.set(job.id, now);
    putJob(job).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Driver — fetch PCM + listen to SSE                                   */
/* ------------------------------------------------------------------ */

/** Fetch a single sentence's PCM and write it to IDB. Idempotent. */
async function fetchAndStorePcm(job: JobRecord, idx: number): Promise<boolean> {
  const rt = ensureRuntime(job.id);
  if (rt.stored.has(idx) || rt.inflight.has(idx)) return false;
  if (await hasPcm(job.id, idx)) {
    rt.stored.add(idx);
    return false;
  }
  rt.inflight.add(idx);
  try {
    const res = await fetch(
      apiUrl(`/api/jobs/${job.serverJobId}/pcm/${idx}`),
    );
    if (res.status === 503) {
      // Still pending on server — just drop; SSE will re-notify when it's ready.
      return false;
    }
    if (res.status === 404 || res.status === 410) {
      // Server forgot the job or freed the PCM. For 404 during an active
      // fetch, flag as interrupted (handled above too); for 410 we've
      // already drained and this was a duplicate request.
      if (res.status === 404) {
        await markInterrupted(job.id);
      }
      return false;
    }
    if (!res.ok) {
      console.warn(`[jobs] pcm fetch ${job.id}/${idx} → ${res.status}`);
      return false;
    }
    const buf = await res.arrayBuffer();
    await putPcm(job.id, idx, buf);
    rt.stored.add(idx);
    return true;
  } catch (err) {
    console.warn(`[jobs] pcm fetch ${job.id}/${idx} failed`, err);
    return false;
  } finally {
    rt.inflight.delete(idx);
  }
}

/** Open the SSE stream for a job and wire handlers. */
function openEventStream(job: JobRecord): void {
  const rt = ensureRuntime(job.id);
  if (rt.eventSource) return; // already connected
  if (rt.paused) return;
  if (rt.runStartedAt === undefined) {
    rt.runStartedAt = Date.now();
    rt.runStartCompleted = job.completedCount;
  }

  const url = apiUrl(`/api/jobs/${job.serverJobId}/events`);
  const es = new EventSource(url);
  rt.eventSource = es;

  const onSnapshot = async (ev: MessageEvent) => {
    // Back-fill: any index the server says is ready and we don't have.
    try {
      const data = JSON.parse(ev.data) as {
        ready: boolean[];
        completed: number;
        failed: number;
        total: number;
        status: JobStatus;
      };
      // Update counters immediately so UI reflects the truth on reconnect.
      const current = cache.get(job.id);
      if (current) {
        const updated = { ...current, completedCount: data.completed, failedCount: data.failed };
        await saveAndNotify(updated);
      }
      // Server-assembled jobs stream the final file directly from disk via
      // /api/jobs/:id/download — skip per-chunk PCM fetches to IndexedDB.
      if (cache.get(job.id)?.serverDownload) return;
      // Dispatch back-fill fetches in parallel, bounded implicitly by the
      // browser's per-origin connection cap (~6 for HTTP/1.1, higher for H2).
      for (let i = 0; i < data.ready.length; i++) {
        if (data.ready[i]) fetchAndStorePcm(cache.get(job.id)!, i).then((stored) => {
          if (stored) onPcmArrived(job.id);
        });
      }
    } catch (err) {
      console.warn('[jobs] snapshot parse failed', err);
    }
  };

  const onProgress = async (ev: MessageEvent) => {
    try {
      const data = JSON.parse(ev.data) as {
        idx: number;
        completed: number;
        failed: number;
        total: number;
        totalAudioSec?: number;
        error?: string;
      };
      const current = cache.get(job.id);
      if (!current) return;
      const updatedTotal = data.total > 0 ? data.total : current.totalSentences;
      let etaSeconds: number | undefined;
      if (data.completed >= 2 && data.completed < updatedTotal) {
        const startTime = rt.runStartedAt ?? current.createdAt;
        const baseCompleted = rt.runStartCompleted ?? 0;
        const deltaCompleted = data.completed - baseCompleted;
        const effectiveCompleted = deltaCompleted >= 2 ? deltaCompleted : data.completed;
        const effectiveElapsedSec =
          deltaCompleted >= 2
            ? (Date.now() - startTime) / 1000
            : (Date.now() - current.createdAt) / 1000;
        if (effectiveElapsedSec > 0 && effectiveCompleted > 0) {
          const remaining = Math.max(0, updatedTotal - data.completed);
          etaSeconds = Math.max(
            1,
            Math.round((effectiveElapsedSec / effectiveCompleted) * remaining),
          );
        }
      }
      const updated: JobRecord = {
        ...current,
        completedCount: data.completed,
        failedCount: data.failed,
        audioSeconds: data.totalAudioSec ?? current.audioSeconds,
        etaSeconds,
      };
      if (updated.serverDownload) {
        // Fast path: no per-chunk HTTP GET or IDB PCM write; just update UI!
        saveThrottledAndNotify(updated);
        return;
      }
      // Start PCM download immediately instead of blocking behind the IDB job metadata write.
      const pcmPromise = !data.error ? fetchAndStorePcm(updated, data.idx) : Promise.resolve(false);
      saveThrottledAndNotify(updated);
      const stored = await pcmPromise;
      if (stored) onPcmArrived(job.id);
    } catch (err) {
      console.warn('[jobs] progress parse failed', err);
    }
  };

  const onDone = async (ev: MessageEvent) => {
    try {
      const data = JSON.parse(ev.data) as {
        completed: number;
        failed: number;
        total: number;
        totalAudioSec?: number;
        status?: JobStatus;
      };
      const current = cache.get(job.id);
      if (!current) return;

      let status: JobStatus = data.status
        ?? (data.failed > 0 && data.completed === 0 ? 'error' : 'done');

      if (!current.serverDownload) {
        // Final sweep: fetch anything still missing (race between progress
        // and done events on fast machines), retrying transient 503s.
        await sweepMissing(current, data.completed);
        // Never present incomplete audio as done: every successfully
        // synthesized sentence must have its PCM stored locally. If the
        // sweep couldn't recover them the audio is gone server-side and
        // only regeneration (Resume) can fix it.
        if (status === 'done') {
          const stored = await storedPcmCount(job.id);
          if (stored < data.completed) {
            status = 'interrupted';
            console.warn(
              `[jobs] job ${job.id}: ${data.completed - stored} of ${data.completed} ` +
              'completed sentences have no stored audio — marking interrupted instead of done',
            );
          }
        }
      }

      const after = cache.get(job.id)!;
      await saveAndNotify({
        ...after,
        status,
        completedCount: data.completed,
        failedCount: data.failed,
        audioSeconds: data.totalAudioSec ?? after.audioSeconds,
        etaSeconds: undefined,
        finishedAt: Date.now(),
      });
    } finally {
      closeEventStream(job.id);
    }
  };

  es.addEventListener('snapshot', (ev) => { void onSnapshot(ev as MessageEvent); });
  es.addEventListener('progress', (ev) => { void onProgress(ev as MessageEvent); });
  es.addEventListener('done', (ev) => { void onDone(ev as MessageEvent); });

  es.onerror = () => {
    // EventSource auto-reconnects unless we close it. If the job has
    // actually vanished, a subsequent GET will 404 and we'll promote it
    // to 'interrupted'. Do a gentle probe.
    probeServer(job.id).catch(() => {});
  };
}

function closeEventStream(id: string): void {
  const rt = runtime.get(id);
  if (!rt) return;
  if (rt.eventSource) {
    try { rt.eventSource.close(); } catch {}
    rt.eventSource = null;
  }
}

/** Check if the server still knows about the job. If 404 → interrupted. */
async function probeServer(id: string): Promise<void> {
  const job = cache.get(id);
  if (!job) return;
  try {
    const res = await fetch(apiUrl(`/api/jobs/${job.serverJobId}`));
    if (res.status === 404) await markInterrupted(id);
  } catch {
    // network blip — EventSource will reconnect on its own
  }
}

async function markInterrupted(id: string): Promise<void> {
  const job = cache.get(id);
  if (!job) return;
  if (job.status === 'done' || job.status === 'cancelled') return;
  closeEventStream(id);
  await saveAndNotify({ ...job, status: 'interrupted' });
}

/** Max rounds the done-sweep re-checks completeness before giving up. */
const SWEEP_MAX_ROUNDS = 4;
/** Delay between sweep retry rounds (ms). Kept short and test-friendly. */
const SWEEP_RETRY_DELAY_MS = 150;

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Fetch everything ready on the server that we don't have yet.
 *
 * A server-"ready" index can transiently 503 (and live-progress fetches
 * silently drop on 503), so a single pass isn't enough: after each
 * parallel fetch pass we re-check completeness against
 * `expectedCompleted` (the server's count of successful sentences) and
 * retry still-missing indices, up to SWEEP_MAX_ROUNDS rounds with a
 * SWEEP_RETRY_DELAY_MS pause between them. Gives up after that — the
 * caller decides what an incomplete job becomes.
 */
async function sweepMissing(job: JobRecord, expectedCompleted: number): Promise<void> {
  for (let round = 0; round < SWEEP_MAX_ROUNDS; round++) {
    if (round > 0) await delay(SWEEP_RETRY_DELAY_MS);
    try {
      const res = await fetch(apiUrl(`/api/jobs/${job.serverJobId}`));
      if (!res.ok) continue;
      const data = await res.json() as { ready: boolean[] };
      const tasks: Promise<boolean>[] = [];
      for (let i = 0; i < data.ready.length; i++) {
        if (data.ready[i]) tasks.push(fetchAndStorePcm(job, i));
      }
      await Promise.all(tasks);
      onPcmArrived(job.id);
      if (await storedPcmCount(job.id) >= expectedCompleted) return;
    } catch (err) {
      console.warn('[jobs] sweepMissing failed', err);
    }
  }
}

/** Called each time a PCM row lands in IDB. Forwards to subscribers. */
function onPcmArrived(_id: string): void {
  // No per-index counter (that lives in the server's progress events);
  // we just nudge listeners so the UI re-renders with the latest IDB row.
  notify();
}

/* ------------------------------------------------------------------ */
/* Public API                                                           */
/* ------------------------------------------------------------------ */

/**
 * POST /api/jobs on the server, persist the record locally, open the
 * SSE stream, and start pulling PCM. Resolves once the record is saved
 * (not when synthesis finishes — the caller drives that via subscribe).
 */
export async function createJob(opts: CreateJobOpts): Promise<JobRecord> {
  const resolvedSpeed = opts.speed !== undefined ? clampJobSpeed(opts.speed) : undefined;
  const res = await fetch(apiUrl('/api/jobs'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: opts.text,
      voice: opts.voice,
      title: opts.title,
      pdfName: opts.pdfName,
      engine: opts.engine ?? 'auto',
      chapters: opts.chapters,
      cover: opts.cover,
      ...(resolvedSpeed !== undefined ? { speed: resolvedSpeed } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to create job: ${res.status}`);
  }
  const data = await res.json() as {
    jobId: string;
    m4bAvailable?: boolean;
    engine?: 'fast' | 'kokoro';
    serverDownload?: boolean;
    voice: string;
    title: string;
    totalSentences: number;
    sentences: string[];
    sampleRate: number;
    createdAt: number;
  };
  const now = Date.now();
  const id = `${now}-${data.jobId}`;
  const job: JobRecord = {
    id,
    serverJobId: data.jobId,
    title: data.title,
    voice: data.voice,
    speed: resolvedSpeed,
    engine: data.engine,
    serverDownload: data.serverDownload,
    audioSeconds: 0,
    sentences: data.sentences,
    text: opts.text,
    chapters: opts.chapters,
    cover: opts.cover,
    downloadFormat: opts.downloadFormat,
    m4bAvailable: data.m4bAvailable,
    sampleRate: data.sampleRate,
    totalSentences: data.totalSentences,
    completedCount: 0,
    failedCount: 0,
    status: 'running',
    createdAt: now,
    finishedAt: null,
    pdfName: opts.pdfName,
  };
  const rt = ensureRuntime(id);
  rt.runStartedAt = now;
  rt.runStartCompleted = 0;
  await saveAndNotify(job);
  openEventStream(job);
  return job;
}

interface ServerJobSummary {
  jobId: string;
  m4bAvailable?: boolean;
  engine?: 'fast' | 'kokoro';
  serverDownload?: boolean;
  hasMp3?: boolean;
  title: string;
  pdfName?: string;
  voice: string;
  status: JobStatus;
  completed: number;
  failed: number;
  total: number;
  totalAudioSec?: number;
  sampleRate?: number;
  createdAt: number;
  finishedAt?: number | null;
}

/**
 * Load every persisted job into memory, sync active/completed jobs from the
 * local server (so jobs started on Mac show up on Phone), and reconnect any
 * running SSE streams. Called once at app boot.
 */
export async function resumeAll(): Promise<void> {
  const all = await allJobs();
  for (const j of all) cache.set(j.id, j);
  notify();

  // Fetch the server's persisted job list once. If the server is offline or
  // this is a static Vercel deploy (HTML fallback), bail out cleanly and keep
  // local IDB jobs untouched.
  let serverJobs: ServerJobSummary[];
  try {
    const res = await fetch(apiUrl('/api/jobs'));
    if (!isJsonResponse(res)) return;
    const body = (await res.json()) as { jobs?: ServerJobSummary[] };
    if (!Array.isArray(body.jobs)) return;
    serverJobs = body.jobs;
  } catch {
    return;
  }

  const serverById = new Map<string, ServerJobSummary>();
  for (const sj of serverJobs) {
    if (sj?.jobId) serverById.set(sj.jobId, sj);
  }

  const knownServerIds = new Set<string>();
  for (const j of all) {
    knownServerIds.add(j.serverJobId);
    const sj = serverById.get(j.serverJobId);

    if (!sj) {
      if (j.status === 'running' || j.status === 'paused') {
        await markInterrupted(j.id);
      } else if (j.serverDownload && j.status === 'done') {
        // Server-hosted audiobook was deleted on another device; prune stale row.
        runtime.delete(j.id);
        cache.delete(j.id);
        await deleteJobRecord(j.id);
        notify();
      }
      continue;
    }

    const updated: JobRecord = {
      ...j,
      engine: sj.engine ?? j.engine,
      serverDownload: sj.serverDownload ?? j.serverDownload,
      m4bAvailable: sj.m4bAvailable,
      completedCount: sj.completed,
      failedCount: sj.failed,
      totalSentences: sj.total || j.totalSentences,
      audioSeconds: sj.totalAudioSec ?? j.audioSeconds,
      status: j.status === 'paused' && sj.status === 'running' ? 'paused' : sj.status,
      finishedAt: sj.finishedAt ?? j.finishedAt,
    };
    await saveAndNotify(updated);

    if (updated.status === 'running') {
      openEventStream(updated);
    }
  }

  // Import jobs created on other devices (e.g. converted on Mac → download on Phone).
  for (const sj of serverJobs) {
    if (!sj?.jobId || knownServerIds.has(sj.jobId) || sj.status === 'cancelled') continue;
    const imported: JobRecord = {
      id: `srv-${sj.jobId}`,
      serverJobId: sj.jobId,
      title: sj.title || 'Untitled',
      voice: sj.voice || 'af_heart',
      engine: sj.engine,
      serverDownload: sj.serverDownload ?? true,
      m4bAvailable: sj.m4bAvailable,
      audioSeconds: sj.totalAudioSec ?? 0,
      sentences: [],
      text: '',
      sampleRate: sj.sampleRate ?? 24000,
      totalSentences: sj.total || 0,
      completedCount: sj.completed || 0,
      failedCount: sj.failed || 0,
      status: sj.status,
      createdAt: sj.createdAt || Date.now(),
      finishedAt: sj.finishedAt ?? null,
      pdfName: sj.pdfName || `${sj.title || 'Untitled'}.pdf`,
    };
    await saveAndNotify(imported);
    if (imported.status === 'running') {
      openEventStream(imported);
    }
  }
}

export async function pauseJob(id: string): Promise<void> {
  const job = cache.get(id);
  if (!job || job.status !== 'running') return;
  const rt = ensureRuntime(id);
  rt.paused = true;
  closeEventStream(id);
  await saveAndNotify({ ...job, status: 'paused' });
}

export async function resumeJob(id: string): Promise<void> {
  const job = cache.get(id);
  if (!job) return;
  const retryFailed = job.serverDownload && job.failedCount > 0 &&
    (job.status === 'error' || job.status === 'done');
  if (job.status !== 'paused' && job.status !== 'interrupted' && !retryFailed) return;

  if (job.status === 'interrupted' || retryFailed) {
    // First attempt true mid-book resume on the server (preserves existing
    // chunk-*.pcm / chunk-*.wav files and client IDB PCM).
    const resumeRes = await fetch(apiUrl(`/api/jobs/${job.serverJobId}/resume`), {
      method: 'POST',
    });

    if (resumeRes.ok) {
      const ct = (resumeRes.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) {
        throw new Error('Server is unavailable for job resume.');
      }
      const data = (await resumeRes.json()) as {
        status?: JobStatus;
        completed?: number;
        failed?: number;
        total?: number;
        totalAudioSec?: number;
        engine?: 'fast' | 'kokoro';
        serverDownload?: boolean;
        m4bAvailable?: boolean;
        sampleRate?: number;
        finishedAt?: number | null;
      };
      const nextStatus: JobStatus = data.status === 'done' ? 'done' : 'running';
      const rt = ensureRuntime(id);
      rt.paused = false;
      rt.inflight.clear();
      rt.runStartedAt = Date.now();
      rt.runStartCompleted =
        typeof data.completed === 'number' ? data.completed : job.completedCount;
      await saveAndNotify({
        ...job,
        engine: data.engine ?? job.engine,
        serverDownload: data.serverDownload ?? job.serverDownload,
        m4bAvailable: data.m4bAvailable ?? job.m4bAvailable,
        status: nextStatus,
        completedCount:
          typeof data.completed === 'number' ? data.completed : job.completedCount,
        failedCount: 0,
        totalSentences:
          typeof data.total === 'number' && data.total > 0 ? data.total : job.totalSentences,
        audioSeconds:
          typeof data.totalAudioSec === 'number' ? data.totalAudioSec : job.audioSeconds,
        sampleRate: data.sampleRate ?? job.sampleRate,
        finishedAt: nextStatus === 'done' ? (data.finishedAt ?? Date.now()) : null,
        etaSeconds: undefined,
      });
      if (nextStatus === 'running') {
        openEventStream(cache.get(id)!);
      }
      return;
    }

    if (resumeRes.status !== 404) {
      const err = await resumeRes.json().catch(() => ({}));
      throw new Error(
        (err as { error?: string }).error || `Failed to resume job: ${resumeRes.status}`,
      );
    }

    // Server returned 404 (job directory gone). Fall back to re-creating from
    // stored text and clearing stale IDB PCM.
    await db.tx(STORE_PCM, 'readwrite', async (tx) => {
      const range = IDBKeyRange.bound([id, -Infinity], [id, Infinity]);
      await idbDeleteRange(tx.objectStore(STORE_PCM), range);
    });
    let restartText = job.text;
    if (!restartText) {
      try {
        const detailRes = await fetch(apiUrl(`/api/jobs/${job.serverJobId}`));
        if (isJsonResponse(detailRes)) {
          const detail = (await detailRes.json()) as { sentences?: string[] };
          if (Array.isArray(detail.sentences) && detail.sentences.length > 0) {
            restartText = detail.sentences.join(' ');
          }
        }
      } catch { /* ignore */ }
    }
    if (!restartText) {
      throw new Error('Original text is not stored on this device — open the document from Library to convert again.');
    }
    const res = await fetch(apiUrl('/api/jobs'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: restartText,
        chapters: job.chapters,
        cover: job.cover,
        voice: job.voice,
        title: job.title,
        pdfName: job.pdfName,
        engine: job.engine ?? 'auto',
        ...(job.speed !== undefined ? { speed: job.speed } : {}),
      }),
    });
    if (!res.ok) throw new Error('Failed to restart job on server.');
    const data = await res.json() as {
      jobId: string;
      m4bAvailable?: boolean;
      engine?: 'fast' | 'kokoro';
      serverDownload?: boolean;
      totalSentences: number;
      sentences?: string[];
      sampleRate: number;
    };
    const now = Date.now();
    const rt = ensureRuntime(id);
    rt.paused = false;
    rt.inflight.clear();
    rt.runStartedAt = now;
    rt.runStartCompleted = 0;
    await saveAndNotify({
      ...job,
      serverJobId: data.jobId,
      m4bAvailable: data.m4bAvailable,
      engine: data.engine ?? job.engine,
      serverDownload: data.serverDownload ?? job.serverDownload,
      sentences: data.sentences ?? job.sentences,
      status: 'running',
      completedCount: 0,
      failedCount: 0,
      audioSeconds: 0,
      etaSeconds: undefined,
      totalSentences: data.totalSentences,
      sampleRate: data.sampleRate,
      createdAt: now,
      finishedAt: null,
    });
    openEventStream(cache.get(id)!);
    return;
  }

  // Plain paused → resume.
  const rt = ensureRuntime(id);
  rt.paused = false;
  rt.runStartedAt = Date.now();
  rt.runStartCompleted = job.completedCount;
  await saveAndNotify({ ...job, status: 'running' });
  openEventStream(cache.get(id)!);
}

/** Cancel server-side, wipe local PCM, mark status. */
export async function cancelJob(id: string): Promise<void> {
  const job = cache.get(id);
  if (!job) return;
  closeEventStream(id);
  if (job.status === 'running' || job.status === 'paused') {
    try {
      await fetch(apiUrl(`/api/jobs/${job.serverJobId}`), { method: 'DELETE' });
    } catch { /* ignore — client state of truth is what matters */ }
  }
  await saveAndNotify({ ...job, status: 'cancelled', finishedAt: Date.now() });
}

/** Fully remove a job + its PCM from the device (and server persistence). */
export async function deleteJob(id: string): Promise<void> {
  const job = cache.get(id);
  const deletedByCancel = job?.status === 'running' || job?.status === 'paused';
  await cancelJob(id);
  if (job && !deletedByCancel && job.serverJobId) {
    try {
      await fetch(apiUrl(`/api/jobs/${job.serverJobId}`), { method: 'DELETE' });
    } catch { /* ignore */ }
  }
  closeEventStream(id);
  runtime.delete(id);
  cache.delete(id);
  await deleteJobRecord(id);
  notify();
}

const m4bProgress = new Map<string, number>();

export function getM4bProgress(id: string): number | undefined {
  return m4bProgress.get(id);
}

/** Request encoding once, then poll the same render until its file is ready. */
async function prepareM4b(job: JobRecord): Promise<boolean> {
  if (!job.serverDownload || !job.m4bAvailable) {
    throw new Error('M4B requires a local server with ffmpeg.');
  }
  if (job.status !== 'done' || job.failedCount) {
    throw new Error('M4B requires a complete audiobook with no failed sections.');
  }
  if (m4bProgress.has(job.id)) return false;
  m4bProgress.set(job.id, 0);
  notify();
  try {
    while (cache.get(job.id)?.status === 'done') {
      const res = await fetch(apiUrl(`/api/jobs/${job.serverJobId}/m4b`), { method: 'POST' });
      if (!isJsonResponse(res)) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Could not prepare M4B (HTTP ${res.status}).`);
      }
      const { progress } = await res.json();
      if (res.status === 200) return cache.get(job.id)?.status === 'done';
      if (res.status !== 202) throw new Error('Unexpected M4B encoder response.');
      m4bProgress.set(job.id, Math.max(0, Math.min(99, Math.floor((progress || 0) * 100))));
      notify();
      await delay(1000);
    }
    return false;
  } finally {
    m4bProgress.delete(job.id);
    notify();
  }
}

/** Stream a finished job to the browser's download manager. */
export async function downloadJob(
  id: string,
  format: AudioFormat = 'mp3',
  sentenceGapMs = 150,
  onProgress?: (pct: number) => void,
): Promise<void> {
  const job = cache.get(id);
  if (!job) throw new Error('job not found');

  const filename = filenameFromPdfName(job.pdfName, '.' + format);
  if (format === 'm4b' && !(await prepareM4b(job))) return;

  // Fast server-direct download: streams assembled MP3 (via native ffmpeg) or
  // WAV straight from disk to the browser's download manager — zero IDB reads,
  // zero browser RAM spikes, zero single-threaded JS lamejs encoding.
  if (job.serverDownload) {
    if (format !== 'm4b') {
      const check = await fetch(apiUrl(`/api/jobs/${job.serverJobId}`));
      if (check.status === 404) {
        await markInterrupted(job.id);
        throw new Error('Audio expired on server (server restarted). Click Restart to regenerate.');
      }
      if (!check.ok) {
        throw new Error(`Server returned ${check.status} for job download.`);
      }
    }
    onProgress?.(50);
    const url =
      apiUrl(`/api/jobs/${job.serverJobId}/download`) +
      `?format=${encodeURIComponent(format)}&silenceMs=${encodeURIComponent(String(sentenceGapMs))}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1500);
    onProgress?.(100);
    return;
  }

  const pcms = await getAllPcm(id);
  if (pcms.length === 0) throw new Error('No audio stored for this job yet.');

  const stream = format === 'mp3'
    ? encodeMp3Stream(pcms, job.sampleRate, sentenceGapMs, 128,
        onProgress ? (idx, total) => onProgress(Math.round((idx / total) * 100)) : undefined)
    : encodeWavStream(pcms, job.sampleRate, sentenceGapMs);

  await streamDownload(filename, stream);
}

/**
 * Assemble a WAV Blob without triggering download. Useful for preview
 * playback of a completed job.
 */
export async function assembleWav(id: string, sentenceGapMs = 150): Promise<Blob> {
  const job = cache.get(id);
  if (!job) throw new Error('job not found');
  const pcms = await getAllPcm(id);
  if (pcms.length === 0) throw new Error('No audio stored.');
  return encodeWavFromChunks(pcms, job.sampleRate, sentenceGapMs);
}

/** Count of PCM rows stored for a job — used by UI to show "audio on disk". */
export async function storedPcmCount(id: string): Promise<number> {
  return db.tx(STORE_PCM, 'readonly', (tx) => new Promise<number>((resolve, reject) => {
    const range = IDBKeyRange.bound([id, -Infinity], [id, Infinity]);
    const r = tx.objectStore(STORE_PCM).count(range);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}

/** Approximate stored audio size in bytes across all jobs. */
export async function totalStoredBytes(): Promise<number> {
  return db.tx(STORE_PCM, 'readonly', (tx) =>
    new Promise<number>((resolve, reject) => {
      const store = tx.objectStore(STORE_PCM);
      let total = 0;
      const cur = store.openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) { resolve(total); return; }
        const v = c.value as { pcm: ArrayBuffer };
        total += v.pcm.byteLength;
        c.continue();
      };
      cur.onerror = () => reject(cur.error);
    }),
  );
}

/** Delete all jobs that are in a terminal state (done, cancelled, error). */
export async function clearTerminalJobs(): Promise<void> {
  const all = await allJobs();
  const terminal: JobRecord[] = all.filter(
    j => j.status === 'done' || j.status === 'cancelled' || j.status === 'error',
  );
  await Promise.all(terminal.map(j => deleteJob(j.id)));
}

/**
 * Open a save-file picker immediately (within the user-gesture window) and
 * stream WAV audio to disk sentence-by-sentence as PCM arrives from the
 * ongoing SSE feed. The WAV header is written with placeholder sizes first;
 * on completion we seek back and patch in the real RIFF/data chunk sizes.
 *
 * Requires the File System Access API (Chrome / Edge). Throws a descriptive
 * error on unsupported browsers.
 */
interface SaveFilePickerWindow extends Window {
  showSaveFilePicker(options?: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }): Promise<{
    createWritable(): Promise<{
      write(data: Uint8Array): Promise<void>;
      seek(position: number): Promise<void>;
      close(): Promise<void>;
    }>;
  }>;
}

export async function streamJobLive(id: string): Promise<void> {
  const job = cache.get(id);
  if (!job) throw new Error('job not found');
  if (!('showSaveFilePicker' in window)) {
    throw new Error(
      'File System Access API not supported in this browser. Use the Download button once the job completes.',
    );
  }

  const filename = filenameFromPdfName(job.pdfName, '.wav');

  // Must call showSaveFilePicker synchronously before any await so it stays
  // within the user-gesture window; the picker will be blocked otherwise.
  const handle = await (window as unknown as SaveFilePickerWindow).showSaveFilePicker({
    suggestedName: filename,
    types: [{ description: 'WAV Audio', accept: { 'audio/wav': ['.wav'] } }],
  });
  const writable = await handle.createWritable();

  const sampleRate = job.sampleRate;
  const silenceSamples = Math.round(0.15 * sampleRate); // 150 ms gap
  const silenceInt16 = new Int16Array(silenceSamples);   // zeroes

  // Write a 44-byte placeholder WAV header. Sizes will be patched at the end.
  const headerBuf = new ArrayBuffer(44);
  const hv = new DataView(headerBuf);
  let p = 0;
  const ws = (s: string) => { for (let i = 0; i < s.length; i++) hv.setUint8(p++, s.charCodeAt(i)); };
  const u32 = (n: number) => { hv.setUint32(p, n, true); p += 4; };
  const u16 = (n: number) => { hv.setUint16(p, n, true); p += 2; };
  ws('RIFF'); u32(0xffffffff); ws('WAVE');
  ws('fmt '); u32(16); u16(1); u16(1);
  u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16);
  ws('data'); u32(0xffffffff);
  await writable.write(new Uint8Array(headerBuf));

  let totalDataBytes = 0;
  let nextIdx = 0;

  // Drain any PCM already in IDB (job may already be partially done).
  const drainAvailable = async () => {
    while (true) {
      const chunk = await getPcmAt(id, nextIdx);
      if (!chunk) break;

      // Convert Float32 → Int16
      const int16 = new Int16Array(chunk.length);
      for (let i = 0; i < chunk.length; i++) {
        let s = chunk[i];
        if (s > 1) s = 1; else if (s < -1) s = -1;
        int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      await writable.write(new Uint8Array(int16.buffer));
      totalDataBytes += int16.byteLength;

      // Silence gap between sentences
      if (nextIdx < job.totalSentences - 1) {
        await writable.write(new Uint8Array(silenceInt16.buffer));
        totalDataBytes += silenceInt16.byteLength;
      }
      nextIdx++;
    }
  };

  await drainAvailable();

  // If the job isn't already in a terminal state, subscribe and keep draining.
  const currentStatus = cache.get(id)?.status;
  if (
    currentStatus !== 'done' &&
    currentStatus !== 'error' &&
    currentStatus !== 'cancelled' &&
    currentStatus !== 'interrupted'
  ) {
    await new Promise<void>((resolve) => {
      const unsub = subscribe(async () => {
        await drainAvailable();
        const j = cache.get(id);
        if (!j) { unsub(); resolve(); return; }
        if (
          j.status === 'done' ||
          j.status === 'error' ||
          j.status === 'cancelled' ||
          j.status === 'interrupted'
        ) {
          unsub();
          resolve();
        }
      });
    });
  }

  // Patch the real RIFF chunk size at offset 4 (= 36 + totalDataBytes).
  const riffSizeBuf = new ArrayBuffer(4);
  new DataView(riffSizeBuf).setUint32(0, 36 + totalDataBytes, true);
  await writable.seek(4);
  await writable.write(new Uint8Array(riffSizeBuf));

  // Patch the real data chunk size at offset 40.
  const dataSizeBuf = new ArrayBuffer(4);
  new DataView(dataSizeBuf).setUint32(0, totalDataBytes, true);
  await writable.seek(40);
  await writable.write(new Uint8Array(dataSizeBuf));

  await writable.close();
}
