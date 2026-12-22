/**
 * server/store.js — File-backed persistence for the shared library & TTS jobs.
 *
 * Layout under DATA_DIR (default: ./server/data, gitignored):
 *   library/
 *     <docId>.json          — DocumentRecord (textChunks, thumbnail, progress)
 *     _tombstones.json      — deleted doc IDs so deletions sync across devices
 *   jobs/
 *     <jobId>/
 *       meta.json           — job metadata, chunk manifest, mp3File pointer
 *       chunk-00000.pcm|wav — synthesized audio chunks
 *       output.mp3          — assembled MP3 ready for instant download/playback
 *
 * Uses atomic write-then-rename so crashes or restarts never leave half-written
 * JSON files behind, and requires zero native dependencies.
 */

import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Strict safe filename allowlist for doc & job IDs (blocks path traversal). */
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TOMBSTONES = 5000;

export function isValidId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data), 'utf8');
  await rename(tmpPath, filePath);
}

/**
 * Create a disk-backed store rooted at `dataRoot`.
 * Accepts an explicit path so unit tests can point at an isolated temp dir.
 */
export function createStore(dataRoot = process.env.DATA_DIR || resolve(__dirname, 'data')) {
  const root = resolve(dataRoot);
  const libraryDir = join(root, 'library');
  const jobsDir = join(root, 'jobs');
  const tombstonesPath = join(libraryDir, '_tombstones.json');

  // Serialize tombstone mutations within this process so concurrent PUT/DELETE
  // calls never clobber each other.
  let tombstoneQueue = Promise.resolve();
  const withTombstones = (fn) => {
    const next = tombstoneQueue.then(fn, fn);
    tombstoneQueue = next.catch(() => {});
    return next;
  };

  async function init() {
    await mkdir(libraryDir, { recursive: true });
    await mkdir(jobsDir, { recursive: true });
  }

  /* ---------------------- Library persistence ---------------------- */

  function docFilePath(id) {
    if (!isValidId(id)) throw new Error('Invalid document id');
    const full = resolve(libraryDir, `${id}.json`);
    if (!full.startsWith(libraryDir)) throw new Error('Invalid document path');
    return full;
  }

  async function readTombstones() {
    try {
      const raw = await readFile(tombstonesPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  async function addTombstone(id) {
    return withTombstones(async () => {
      const list = await readTombstones();
      if (list.includes(id)) return;
      list.push(id);
      const trimmed = list.length > MAX_TOMBSTONES ? list.slice(-MAX_TOMBSTONES) : list;
      await writeJsonAtomic(tombstonesPath, trimmed);
    });
  }

  async function removeTombstone(id) {
    return withTombstones(async () => {
      const list = await readTombstones();
      if (!list.includes(id)) return;
      await writeJsonAtomic(
        tombstonesPath,
        list.filter((x) => x !== id),
      );
    });
  }

  async function listLibrary() {
    await mkdir(libraryDir, { recursive: true });
    const [entries, deletedIds] = await Promise.all([
      readdir(libraryDir, { withFileTypes: true }),
      readTombstones(),
    ]);

    const documents = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('_')) {
        continue;
      }
      try {
        const raw = await readFile(join(libraryDir, entry.name), 'utf8');
        const doc = JSON.parse(raw);
        if (doc && typeof doc.id === 'string' && Array.isArray(doc.textChunks)) {
          documents.push(doc);
        }
      } catch (err) {
        console.warn(`[store] skipping corrupt library file ${entry.name}:`, err.message);
      }
    }
    documents.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return { documents, deletedIds };
  }

  async function getLibraryDoc(id) {
    if (!isValidId(id)) return null;
    try {
      const raw = await readFile(docFilePath(id), 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async function putLibraryDoc(doc) {
    if (!doc || !isValidId(doc.id)) throw new Error('Invalid document id');
    await mkdir(libraryDir, { recursive: true });
    const record = {
      id: doc.id,
      name: String(doc.name || 'Untitled.pdf').slice(0, 300),
      textChunks: Array.isArray(doc.textChunks) ? doc.textChunks.map(String) : [],
      thumbnail: typeof doc.thumbnail === 'string' ? doc.thumbnail : '',
      lastReadIndex: Math.max(0, Number(doc.lastReadIndex) || 0),
      totalSentences: Math.max(
        0,
        Number(doc.totalSentences) || (Array.isArray(doc.textChunks) ? doc.textChunks.length : 0),
      ),
      addedAt: Number(doc.addedAt) || Date.now(),
      updatedAt: Number(doc.updatedAt) || Date.now(),
    };
    await writeJsonAtomic(docFilePath(record.id), record);
    await removeTombstone(record.id);
    return record;
  }

  async function updateLibraryProgress(id, lastReadIndex, updatedAt = Date.now()) {
    const existing = await getLibraryDoc(id);
    if (!existing) return null;
    const nextIndex = Math.max(
      0,
      Math.min(
        Math.max(0, (existing.totalSentences || existing.textChunks?.length || 1) - 1),
        Math.floor(Number(lastReadIndex) || 0),
      ),
    );
    const updated = {
      ...existing,
      lastReadIndex: nextIndex,
      updatedAt: Number(updatedAt) || Date.now(),
    };
    await writeJsonAtomic(docFilePath(id), updated);
    return updated;
  }

  async function deleteLibraryDoc(id) {
    if (!isValidId(id)) throw new Error('Invalid document id');
    await rm(docFilePath(id), { force: true });
    await addTombstone(id);
    return { ok: true };
  }

  /* ------------------------ Job persistence ------------------------ */

  function getJobDir(jobId) {
    if (!isValidId(jobId)) throw new Error('Invalid job id');
    const full = resolve(jobsDir, jobId);
    if (!full.startsWith(jobsDir)) throw new Error('Invalid job path');
    return full;
  }

  async function ensureJobDir(jobId) {
    const dir = getJobDir(jobId);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  async function saveJobMeta(job) {
    if (!job || !isValidId(job.id)) return;
    const dir = job.dir || getJobDir(job.id);
    if (!(await fileExists(dir))) return;
    const meta = {
      version: 1,
      id: job.id,
      engine: job.engine || 'kokoro',
      voice: job.voice || 'af_heart',
      title: job.title || 'Untitled',
      pdfName: job.pdfName || `${job.title || 'Untitled'}.pdf`,
      sentences: Array.isArray(job.sentences) ? job.sentences : [],
      state: Array.isArray(job.state) ? job.state : [],
      errors: Array.isArray(job.errors) ? job.errors : [],
      completed: Number(job.completed) || 0,
      failed: Number(job.failed) || 0,
      totalAudioSec: Number(job.totalAudioSec) || 0,
      sampleRate: Number(job.sampleRate) || 24000,
      status: job.status || 'done',
      createdAt: Number(job.createdAt) || Date.now(),
      finishedAt: job.finishedAt ?? null,
      chunks: Array.isArray(job.chunks)
        ? job.chunks.map((c) =>
            c
              ? {
                  file: basename(c.path),
                  format: c.format || 'pcm',
                  dataOffset: c.dataOffset || 0,
                  dataBytes: c.dataBytes || 0,
                  sampleRate: c.sampleRate || 24000,
                }
              : null,
          )
        : [],
      mp3File: job.mp3Path ? basename(job.mp3Path) : null,
    };
    await writeJsonAtomic(join(dir, 'meta.json'), meta);
  }

  async function deleteJobDir(jobId) {
    if (!isValidId(jobId)) return;
    await rm(getJobDir(jobId), { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Rehydrate all persisted jobs from disk on server startup.
   * - Completed jobs stay `done` with their chunks & assembled MP3 intact.
   * - In-flight (`running`) jobs from a prior process are flipped to
   *   `interrupted` so clients know to offer a Restart button.
   * - Cancelled jobs are cleaned up from disk.
   */
  async function loadPersistedJobs() {
    await mkdir(jobsDir, { recursive: true });
    const entries = await readdir(jobsDir, { withFileTypes: true });
    const restored = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidId(entry.name)) continue;
      const dir = join(jobsDir, entry.name);
      const metaPath = join(dir, 'meta.json');
      let meta;
      try {
        meta = JSON.parse(await readFile(metaPath, 'utf8'));
      } catch {
        // Orphaned folder with no valid metadata — clean up.
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        continue;
      }

      if (meta.status === 'cancelled') {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        continue;
      }

      const rawChunks = Array.isArray(meta.chunks) ? meta.chunks : [];
      const chunks = new Array(rawChunks.length).fill(null);
      let existingChunkCount = 0;
      for (let i = 0; i < rawChunks.length; i++) {
        const c = rawChunks[i];
        if (!c || !c.file) continue;
        const fullPath = join(dir, basename(c.file));
        if (await fileExists(fullPath)) {
          chunks[i] = {
            path: fullPath,
            format: c.format || 'pcm',
            dataOffset: c.dataOffset || 0,
            dataBytes: c.dataBytes || 0,
            sampleRate: c.sampleRate || meta.sampleRate || 24000,
          };
          existingChunkCount += 1;
        }
      }

      let mp3Path = null;
      const candidateMp3 = meta.mp3File ? join(dir, basename(meta.mp3File)) : join(dir, 'output.mp3');
      if (await fileExists(candidateMp3)) {
        mp3Path = candidateMp3;
      }

      let status = meta.status;
      let dirty = false;
      if (status === 'running') {
        status = 'interrupted';
        dirty = true;
      } else if (status === 'done' && !mp3Path && existingChunkCount === 0) {
        // Audio files vanished on disk — remove stale metadata.
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        continue;
      }

      const sentences = Array.isArray(meta.sentences) ? meta.sentences : [];
      const job = {
        id: meta.id || entry.name,
        dir,
        engine: meta.engine || 'kokoro',
        voice: meta.voice || 'af_heart',
        title: meta.title || 'Untitled',
        pdfName: meta.pdfName || `${meta.title || 'Untitled'}.pdf`,
        sentences,
        chunks: chunks.length === sentences.length ? chunks : new Array(sentences.length).fill(null),
        state:
          Array.isArray(meta.state) && meta.state.length === sentences.length
            ? meta.state
            : new Array(sentences.length).fill(status === 'done' ? 'done' : 'pending'),
        errors:
          Array.isArray(meta.errors) && meta.errors.length === sentences.length
            ? meta.errors
            : new Array(sentences.length).fill(null),
        completed: Number(meta.completed) || 0,
        failed: Number(meta.failed) || 0,
        totalAudioSec: Number(meta.totalAudioSec) || 0,
        sampleRate: Number(meta.sampleRate) || 24000,
        status,
        createdAt: Number(meta.createdAt) || Date.now(),
        finishedAt: meta.finishedAt ?? null,
        subscribers: new Set(),
        cancelled: false,
        abortController: new AbortController(),
        mp3Promise: mp3Path ? Promise.resolve(mp3Path) : null,
        mp3Path,
      };

      if (dirty) {
        await saveJobMeta(job).catch(() => {});
      }
      restored.push(job);
    }

    restored.sort((a, b) => b.createdAt - a.createdAt);
    return restored;
  }

  return {
    root,
    libraryDir,
    jobsDir,
    init,
    listLibrary,
    getLibraryDoc,
    putLibraryDoc,
    updateLibraryProgress,
    deleteLibraryDoc,
    getJobDir,
    ensureJobDir,
    saveJobMeta,
    deleteJobDir,
    loadPersistedJobs,
  };
}
