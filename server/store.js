/**
 * server/store.js — File-backed persistence for the shared library, annotations & TTS jobs.
 *
 * Layout under DATA_DIR (default: ./server/data, gitignored):
 *   library/
 *     <docId>.json          — DocumentRecord (textChunks, thumbnail, progress, chapters, etc.)
 *     _tombstones.json      — deleted doc IDs so deletions sync across devices
 *   annotations/
 *     <docId>.json          — { items: AnnotationRecord[], deletedIds: string[] }
 *   jobs/
 *     <jobId>/
 *       meta.json           — job metadata, chunk manifest, mp3File pointer
 *       chunk-00000.pcm|wav — synthesized audio chunks
 *       output.mp3          — assembled MP3 ready for instant download/playback
 *       cover.jpeg|png      — optional source thumbnail, stored just once
 *       output.m4b          — optional chaptered audiobook, published atomically
 *
 * Uses atomic write-then-rename so crashes or restarts never leave half-written
 * JSON files behind, and requires zero native dependencies.
 */

import { access, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAST_SAMPLE_RATE, parseWavDataRange } from './fast-tts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Strict safe filename allowlist for doc, annotation & job IDs (blocks path traversal). */
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TOMBSTONES = 5000;
const VALID_SOURCE_TYPES = new Set(['pdf', 'epub', 'url', 'text']);
const VALID_ANNOTATION_KINDS = new Set(['bookmark', 'highlight', 'note']);
const CHUNK_FILE_RE = /^chunk-(\d+)\.(pcm|wav)$/;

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

function sanitizeChapters(rawChapters) {
  if (!Array.isArray(rawChapters)) return undefined;
  const out = [];
  for (let i = 0; i < rawChapters.length; i++) {
    const ch = rawChapters[i];
    if (!ch || typeof ch !== 'object') continue;
    const id =
      typeof ch.id === 'string' && ch.id.trim() ? ch.id.trim().slice(0, 128) : `ch-${i}`;
    const title = String(ch.title || `Chapter ${i + 1}`)
      .trim()
      .slice(0, 300);
    const startIndex = Math.max(0, Math.floor(Number(ch.startIndex) || 0));
    const endIndex = Math.max(startIndex, Math.floor(Number(ch.endIndex) || startIndex));
    const entry = { id, title, startIndex, endIndex };
    if (ch.level !== undefined && Number.isFinite(Number(ch.level))) {
      entry.level = Math.max(0, Math.floor(Number(ch.level)));
    }
    if (ch.pageNumber !== undefined && Number.isFinite(Number(ch.pageNumber))) {
      entry.pageNumber = Math.max(1, Math.floor(Number(ch.pageNumber)));
    }
    out.push(entry);
  }
  return out;
}

function sanitizeParagraphBreaks(rawBreaks) {
  if (!Array.isArray(rawBreaks)) return undefined;
  const set = new Set();
  for (const v of rawBreaks) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0) set.add(n);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function sanitizeAnnotation(docId, raw) {
  if (!raw || !isValidId(raw.id)) throw new Error('Invalid annotation id');
  const now = Date.now();
  const kind =
    typeof raw.kind === 'string' && VALID_ANNOTATION_KINDS.has(raw.kind) ? raw.kind : 'bookmark';
  const record = {
    id: raw.id,
    docId,
    sentenceIndex: Math.max(0, Math.floor(Number(raw.sentenceIndex) || 0)),
    kind,
    sentenceText: typeof raw.sentenceText === 'string' ? raw.sentenceText.slice(0, 5000) : '',
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
  };
  if (typeof raw.color === 'string' && raw.color.trim()) {
    record.color = raw.color.trim().slice(0, 64);
  }
  if (typeof raw.note === 'string') {
    record.note = raw.note.slice(0, 20000);
  }
  if (typeof raw.chapterTitle === 'string' && raw.chapterTitle.trim()) {
    record.chapterTitle = raw.chapterTitle.trim().slice(0, 300);
  }
  return record;
}

/**
 * Create a disk-backed store rooted at `dataRoot`.
 * Accepts an explicit path so unit tests can point at an isolated temp dir.
 */
export function createStore(dataRoot = process.env.DATA_DIR || resolve(__dirname, 'data')) {
  const root = resolve(dataRoot);
  const libraryDir = join(root, 'library');
  const annotationsDir = join(root, 'annotations');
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

  // Serialize annotation mutations per docId.
  const annotationQueues = new Map();
  const withDocAnnotations = (docId, fn) => {
    const prev = annotationQueues.get(docId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    annotationQueues.set(docId, tail);
    tail.finally(() => {
      if (annotationQueues.get(docId) === tail) {
        annotationQueues.delete(docId);
      }
    });
    return next;
  };

  // Serialize job meta.json writes per jobId so periodic checkpoints cannot
  // clobber a later status='done' update.
  const jobMetaQueues = new Map();
  const withJobMetaWrite = (jobId, fn) => {
    const prev = jobMetaQueues.get(jobId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    jobMetaQueues.set(jobId, tail);
    tail.finally(() => {
      if (jobMetaQueues.get(jobId) === tail) {
        jobMetaQueues.delete(jobId);
      }
    });
    return next;
  };

  // Instance-scoped in-memory library & tombstone caches so GET /api/library
  // and GET /api/library/:id avoid re-reading and re-parsing every book JSON
  // from disk on every request.
  let libraryCache = null; // Map<string, DocumentRecord>
  let libraryCachePromise = null;
  let tombstonesCache = null; // string[]

  async function init() {
    await mkdir(libraryDir, { recursive: true });
    await mkdir(annotationsDir, { recursive: true });
    await mkdir(jobsDir, { recursive: true });
  }

  /* ---------------------- Library persistence ---------------------- */

  function docFilePath(id) {
    if (!isValidId(id)) throw new Error('Invalid document id');
    const full = resolve(libraryDir, `${id}.json`);
    if (!full.startsWith(libraryDir)) throw new Error('Invalid document path');
    return full;
  }

  async function ensureLibraryCache() {
    if (libraryCache) return libraryCache;
    if (libraryCachePromise) return libraryCachePromise;
    libraryCachePromise = (async () => {
      await mkdir(libraryDir, { recursive: true });
      const entries = await readdir(libraryDir, { withFileTypes: true });
      const map = new Map();
      await Promise.all(
        entries.map(async (entry) => {
          if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('_')) {
            return;
          }
          try {
            const raw = await readFile(join(libraryDir, entry.name), 'utf8');
            const doc = JSON.parse(raw);
            if (doc && typeof doc.id === 'string' && Array.isArray(doc.textChunks)) {
              map.set(doc.id, doc);
            }
          } catch (err) {
            console.warn(`[store] skipping corrupt library file ${entry.name}:`, err.message);
          }
        }),
      );
      libraryCache = map;
      return map;
    })().finally(() => {
      libraryCachePromise = null;
    });
    return libraryCachePromise;
  }

  async function readTombstones() {
    if (tombstonesCache) return tombstonesCache.slice();
    try {
      const raw = await readFile(tombstonesPath, 'utf8');
      const parsed = JSON.parse(raw);
      tombstonesCache = Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch {
      tombstonesCache = [];
    }
    return tombstonesCache.slice();
  }

  async function addTombstone(id) {
    return withTombstones(async () => {
      const list = await readTombstones();
      if (list.includes(id)) return;
      list.push(id);
      const trimmed = list.length > MAX_TOMBSTONES ? list.slice(-MAX_TOMBSTONES) : list;
      await writeJsonAtomic(tombstonesPath, trimmed);
      tombstonesCache = trimmed;
    });
  }

  async function removeTombstone(id) {
    return withTombstones(async () => {
      const list = await readTombstones();
      if (!list.includes(id)) return;
      const next = list.filter((x) => x !== id);
      await writeJsonAtomic(tombstonesPath, next);
      tombstonesCache = next;
    });
  }

  async function listLibrary() {
    const [cache, deletedIds] = await Promise.all([
      ensureLibraryCache(),
      readTombstones(),
    ]);
    const documents = Array.from(cache.values())
      .map((doc) => ({ ...doc }))
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return { documents, deletedIds };
  }

  async function getLibraryDoc(id) {
    if (!isValidId(id)) return null;
    const cache = await ensureLibraryCache();
    const doc = cache.get(id);
    return doc ? { ...doc } : null;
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
    const chapters = sanitizeChapters(doc.chapters);
    if (chapters !== undefined) record.chapters = chapters;
    const paragraphBreaks = sanitizeParagraphBreaks(doc.paragraphBreaks);
    if (paragraphBreaks !== undefined) record.paragraphBreaks = paragraphBreaks;
    if (typeof doc.sourceType === 'string' && VALID_SOURCE_TYPES.has(doc.sourceType)) {
      record.sourceType = doc.sourceType;
    }
    if (typeof doc.sourceUrl === 'string' && doc.sourceUrl.trim()) {
      record.sourceUrl = doc.sourceUrl.trim().slice(0, 2000);
    }

    await writeJsonAtomic(docFilePath(record.id), record);
    if (libraryCache) libraryCache.set(record.id, record);
    await removeTombstone(record.id);
    return { ...record };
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
    if (libraryCache) libraryCache.set(id, updated);
    return { ...updated };
  }

  async function deleteLibraryDoc(id) {
    if (!isValidId(id)) throw new Error('Invalid document id');
    await rm(docFilePath(id), { force: true });
    if (libraryCache) libraryCache.delete(id);
    await withDocAnnotations(id, async () => {
      await rm(annotationsFilePath(id), { force: true }).catch(() => {});
    });
    await addTombstone(id);
    return { ok: true };
  }

  /* -------------------- Annotations persistence -------------------- */

  function annotationsFilePath(docId) {
    if (!isValidId(docId)) throw new Error('Invalid document id');
    const full = resolve(annotationsDir, `${docId}.json`);
    if (!full.startsWith(annotationsDir)) throw new Error('Invalid annotations path');
    return full;
  }

  async function readAnnotationsDocUnlocked(docId) {
    try {
      const raw = await readFile(annotationsFilePath(docId), 'utf8');
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed?.items)
        ? parsed.items.filter((x) => x && isValidId(x.id))
        : [];
      const deletedIds = Array.isArray(parsed?.deletedIds)
        ? parsed.deletedIds.filter((x) => typeof x === 'string' && isValidId(x))
        : [];
      return { items, deletedIds };
    } catch {
      return { items: [], deletedIds: [] };
    }
  }

  async function getAnnotationsDoc(docId) {
    if (!isValidId(docId)) throw new Error('Invalid document id');
    return readAnnotationsDocUnlocked(docId);
  }

  async function upsertAnnotation(docId, annotation) {
    if (!isValidId(docId)) throw new Error('Invalid document id');
    const sanitized = sanitizeAnnotation(docId, annotation);
    return withDocAnnotations(docId, async () => {
      await mkdir(annotationsDir, { recursive: true });
      const doc = await readAnnotationsDocUnlocked(docId);
      const idx = doc.items.findIndex((item) => item.id === sanitized.id);
      if (idx >= 0) {
        doc.items[idx] = sanitized;
      } else {
        doc.items.push(sanitized);
      }
      doc.items.sort((a, b) => a.sentenceIndex - b.sentenceIndex || a.createdAt - b.createdAt);
      doc.deletedIds = doc.deletedIds.filter((id) => id !== sanitized.id);
      await writeJsonAtomic(annotationsFilePath(docId), doc);
      return sanitized;
    });
  }

  async function deleteAnnotation(docId, id) {
    if (!isValidId(docId)) throw new Error('Invalid document id');
    if (!isValidId(id)) throw new Error('Invalid annotation id');
    return withDocAnnotations(docId, async () => {
      await mkdir(annotationsDir, { recursive: true });
      const doc = await readAnnotationsDocUnlocked(docId);
      doc.items = doc.items.filter((item) => item.id !== id);
      if (!doc.deletedIds.includes(id)) {
        doc.deletedIds.push(id);
        if (doc.deletedIds.length > MAX_TOMBSTONES) {
          doc.deletedIds = doc.deletedIds.slice(-MAX_TOMBSTONES);
        }
      }
      await writeJsonAtomic(annotationsFilePath(docId), doc);
      return { ok: true, deletedIds: doc.deletedIds };
    });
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
    const meta = {
      version: 1,
      id: job.id,
      engine: job.engine || 'kokoro',
      voice: job.voice || 'af_heart',
      speed: Number.isFinite(Number(job.speed)) ? Number(job.speed) : 1,
      title: job.title || 'Untitled',
      pdfName: job.pdfName || `${job.title || 'Untitled'}.pdf`,
      sentences: Array.isArray(job.sentences) ? job.sentences : [],
      chapterStarts: job.chapterStarts,
      chapters: job.chapters,
      mp3Chapters: job.mp3Chapters,
      coverType: job.coverType,
      state: Array.isArray(job.state) ? job.state : [],
      errors: Array.isArray(job.errors) ? job.errors : [],
      completed: Number(job.completed) || 0,
      failed: Number(job.failed) || 0,
      totalAudioSec: Number(job.totalAudioSec) || 0,
      sampleRate: Number(job.sampleRate) || FAST_SAMPLE_RATE,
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
                  sampleRate: c.sampleRate || FAST_SAMPLE_RATE,
                }
              : null,
          )
        : [],
      mp3File: job.mp3Path ? basename(job.mp3Path) : null,
    };
    return withJobMetaWrite(job.id, async () => {
      if (!(await fileExists(dir))) return;
      await writeJsonAtomic(join(dir, 'meta.json'), meta);
    });
  }

  async function deleteJobDir(jobId) {
    if (!isValidId(jobId)) return;
    return withJobMetaWrite(jobId, async () => {
      await rm(getJobDir(jobId), { recursive: true, force: true }).catch(() => {});
    });
  }

  /**
   * Scan a job directory for valid `chunk-XXXXX.(pcm|wav)` files and clean up
   * corrupt/zero-byte leftovers and temp artifacts.
   */
  async function scanJobChunksOnDisk(dir, sentenceCount, defaultSampleRate) {
    const chunks = new Array(sentenceCount).fill(null);
    const dirEntries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    let validCount = 0;

    for (const entry of dirEntries) {
      if (!entry.isFile()) continue;
      if (
        entry.name.startsWith('chunk-') &&
        (entry.name.endsWith('.tmp') ||
          entry.name.endsWith('.tmp.wav') ||
          entry.name.endsWith('.wav.txt'))
      ) {
        await unlink(join(dir, entry.name)).catch(() => {});
        continue;
      }

      const match = entry.name.match(CHUNK_FILE_RE);
      if (!match) continue;
      const idx = Number(match[1]);
      const format = match[2];
      const fullPath = join(dir, entry.name);

      if (!Number.isInteger(idx) || idx < 0 || idx >= sentenceCount) {
        continue;
      }

      if (format === 'pcm') {
        try {
          const st = await stat(fullPath);
          if (st.size > 0 && st.size % 2 === 0) {
            if (!chunks[idx]) validCount += 1;
            chunks[idx] = {
              path: fullPath,
              format: 'pcm',
              dataOffset: 0,
              dataBytes: st.size,
              sampleRate: defaultSampleRate,
            };
          } else {
            await unlink(fullPath).catch(() => {});
          }
        } catch {
          await unlink(fullPath).catch(() => {});
        }
      } else if (format === 'wav') {
        try {
          const { dataOffset, dataBytes, sampleRate } = await parseWavDataRange(fullPath);
          if (dataBytes > 0) {
            if (!chunks[idx]) validCount += 1;
            chunks[idx] = {
              path: fullPath,
              format: 'wav',
              dataOffset,
              dataBytes,
              sampleRate: sampleRate || defaultSampleRate,
            };
          } else {
            await unlink(fullPath).catch(() => {});
          }
        } catch {
          await unlink(fullPath).catch(() => {});
        }
      }
    }

    return { chunks, validCount };
  }

  /**
   * Rehydrate all persisted jobs from disk on server startup.
   * - Completed jobs with an assembled MP3 stay `done` with persisted stats intact.
   * - Incomplete / non-done jobs (or done jobs without MP3 that have chunk files)
   *   scan actual `chunk-*.pcm|wav` files on disk so resume skips completed chunks.
   * - In-flight (`running`) jobs with all chunks done transition to `done`;
   *   otherwise `running` flips to `interrupted`.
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

      const sentences = Array.isArray(meta.sentences) ? meta.sentences : [];
      const defaultSampleRate = Number(meta.sampleRate) || FAST_SAMPLE_RATE;

      // Speculatively encoded MP3 slices are scratch data. Only raw chunks
      // and atomically renamed final outputs may be reused across restarts.
      for (const file of await readdir(dir, { withFileTypes: true })) {
        if (file.isDirectory() && /^_mp3-[A-Za-z0-9]{6}$/.test(file.name)) {
          await rm(join(dir, file.name), { recursive: true, force: true }).catch(() => {});
        }
      }

      const candidateM4b = join(dir, 'output.m4b');
      await unlink(candidateM4b + '.tmp').catch(() => {});
      await unlink(join(dir, 'chapters.ffmeta')).catch(() => {});
      const m4bStat = await stat(candidateM4b).catch(() => null);
      const m4bPath = m4bStat?.isFile() && m4bStat.size > 0 ? candidateM4b : null;
      const coverType = (meta.coverType === 'png' || meta.coverType === 'jpeg') &&
        await fileExists(join(dir, 'cover.' + meta.coverType)) ? meta.coverType : undefined;

      let mp3Path = null;
      const candidateMp3 = meta.mp3File ? join(dir, basename(meta.mp3File)) : join(dir, 'output.mp3');
      await unlink(`${candidateMp3}.tmp.mp3`).catch(() => {});
      await unlink(join(dir, 'output.mp3.tmp.mp3')).catch(() => {});
      try {
        const mp3Stat = await stat(candidateMp3);
        if (mp3Stat.isFile() && mp3Stat.size > 0) {
          mp3Path = candidateMp3;
        } else {
          await unlink(candidateMp3).catch(() => {});
        }
      } catch {
        // MP3 does not exist
      }

      let status = meta.status || 'done';
      let dirty = false;
      let chunks;
      let state;
      let errors;
      let completed;
      let failed;
      let totalAudioSec;
      let finishedAt = meta.finishedAt ?? null;

      if (status === 'done' && (mp3Path || m4bPath)) {
        // Keep completed encodes and their stats even if raw chunks were removed.
        const rawChunks = Array.isArray(meta.chunks) ? meta.chunks : [];
        chunks = new Array(sentences.length).fill(null);
        for (let i = 0; i < Math.min(rawChunks.length, sentences.length); i++) {
          const c = rawChunks[i];
          if (!c || !c.file) continue;
          const fullPath = join(dir, basename(c.file));
          if (await fileExists(fullPath)) {
            chunks[i] = {
              path: fullPath,
              format: c.format || 'pcm',
              dataOffset: c.dataOffset || 0,
              dataBytes: c.dataBytes || 0,
              sampleRate: c.sampleRate || defaultSampleRate,
            };
          }
        }
        state =
          Array.isArray(meta.state) && meta.state.length === sentences.length
            ? meta.state
            : new Array(sentences.length).fill('done');
        errors =
          Array.isArray(meta.errors) && meta.errors.length === sentences.length
            ? meta.errors
            : new Array(sentences.length).fill(null);
        completed = Number(meta.completed) || 0;
        failed = Number(meta.failed) || 0;
        totalAudioSec = Number(meta.totalAudioSec) || 0;
      } else {
        const scanned = await scanJobChunksOnDisk(dir, sentences.length, defaultSampleRate);
        if (status === 'done' && !mp3Path && scanned.validCount === 0) {
          // Audio files vanished on disk — remove stale metadata.
          await rm(dir, { recursive: true, force: true }).catch(() => {});
          continue;
        }

        chunks = scanned.chunks;
        state = chunks.map((c) => (c ? 'done' : 'pending'));
        errors = new Array(sentences.length).fill(null);
        completed = scanned.validCount;
        failed = 0;
        totalAudioSec = chunks.reduce(
          (sum, c) => sum + (c ? c.dataBytes / 2 / (c.sampleRate || defaultSampleRate) : 0),
          0,
        );

        if (completed !== (Number(meta.completed) || 0) || (Number(meta.failed) || 0) !== 0) {
          dirty = true;
        }

        if (status === 'running') {
          if (sentences.length > 0 && completed === sentences.length) {
            status = 'done';
            finishedAt = finishedAt ?? Date.now();
          } else {
            status = 'interrupted';
          }
          dirty = true;
        }
      }

      const job = {
        id: meta.id || entry.name,
        dir,
        engine: meta.engine || 'kokoro',
        voice: meta.voice || 'af_heart',
        speed: Number.isFinite(Number(meta.speed)) ? Number(meta.speed) : 1,
        title: meta.title || 'Untitled',
        pdfName: meta.pdfName || `${meta.title || 'Untitled'}.pdf`,
        sentences,
        chapterStarts: Array.isArray(meta.chapterStarts) ? meta.chapterStarts : [],
        chapters: Array.isArray(meta.chapters) ? meta.chapters : undefined,
        mp3Chapters: Array.isArray(meta.mp3Chapters) ? meta.mp3Chapters : undefined,
        coverType,
        m4bPath,
        chunks,
        state,
        errors,
        completed,
        failed,
        totalAudioSec,
        sampleRate: defaultSampleRate,
        status,
        createdAt: Number(meta.createdAt) || Date.now(),
        finishedAt,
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
    annotationsDir,
    jobsDir,
    init,
    listLibrary,
    getLibraryDoc,
    putLibraryDoc,
    updateLibraryProgress,
    deleteLibraryDoc,
    getAnnotationsDoc,
    upsertAnnotation,
    deleteAnnotation,
    getJobDir,
    ensureJobDir,
    saveJobMeta,
    deleteJobDir,
    loadPersistedJobs,
  };
}
