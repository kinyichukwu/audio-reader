// @vitest-environment node
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { buildWavHeader } from './fast-tts.js';
import { createStore, isValidId } from './store.js';

let tmpDir;
let store;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(os.tmpdir(), 'ar-store-test-'));
  store = createStore(tmpDir);
  await store.init();
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('server/store.js', () => {
  it('validates IDs strictly to prevent path traversal', () => {
    expect(isValidId('doc-123_abc')).toBe(true);
    expect(isValidId('../etc/passwd')).toBe(false);
    expect(isValidId('a/b')).toBe(false);
    expect(isValidId('')).toBe(false);
  });

  it('persists library documents, progress updates, and tombstones across reloads', async () => {
    await store.putLibraryDoc({
      id: 'doc-1',
      name: 'Book One.pdf',
      textChunks: ['Sentence one.', 'Sentence two.', 'Sentence three.'],
      thumbnail: 'data:image/jpeg;base64,abc',
      lastReadIndex: 0,
      totalSentences: 3,
      addedAt: 1000,
    });
    await store.updateLibraryProgress('doc-1', 2, 2000);

    // Re-instantiate store against the same directory (simulating server restart).
    const reloaded = createStore(tmpDir);
    const { documents, deletedIds } = await reloaded.listLibrary();
    expect(documents).toHaveLength(1);
    expect(documents[0].id).toBe('doc-1');
    expect(documents[0].lastReadIndex).toBe(2);
    expect(deletedIds).toEqual([]);

    await reloaded.deleteLibraryDoc('doc-1');
    const afterDelete = await reloaded.listLibrary();
    expect(afterDelete.documents).toHaveLength(0);
    expect(afterDelete.deletedIds).toEqual(['doc-1']);
  });

  it('restores completed jobs with MP3, flips running jobs to interrupted, and cleans cancelled jobs', async () => {
    // 1. Completed job with persisted MP3
    const doneDir = await store.ensureJobDir('job-done-1');
    const mp3Path = join(doneDir, 'output.mp3');
    await writeFile(mp3Path, Buffer.from('ID3-fake-mp3'));
    await store.saveJobMeta({
      id: 'job-done-1',
      dir: doneDir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Finished Book',
      pdfName: 'Finished Book.pdf',
      sentences: ['Hello world.'],
      state: ['done'],
      errors: [null],
      completed: 1,
      failed: 0,
      totalAudioSec: 4.5,
      sampleRate: 24000,
      status: 'done',
      createdAt: 1000,
      finishedAt: 2000,
      chunks: [],
      mp3Path,
    });

    // 2. Previously-running job interrupted by crash/restart
    const runDir = await store.ensureJobDir('job-run-2');
    await store.saveJobMeta({
      id: 'job-run-2',
      dir: runDir,
      engine: 'fast',
      voice: 'af_heart',
      title: 'Interrupted Book',
      pdfName: 'Interrupted Book.pdf',
      sentences: ['One.', 'Two.'],
      state: ['done', 'pending'],
      errors: [null, null],
      completed: 1,
      failed: 0,
      totalAudioSec: 2,
      sampleRate: 24000,
      status: 'running',
      createdAt: 3000,
      finishedAt: null,
      chunks: [null, null],
      mp3Path: null,
    });

    // 3. Cancelled job (should be pruned on restart)
    const cancelDir = await store.ensureJobDir('job-cancel-3');
    await store.saveJobMeta({
      id: 'job-cancel-3',
      dir: cancelDir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Cancelled Book',
      pdfName: 'Cancelled.pdf',
      sentences: ['Nope.'],
      state: ['pending'],
      errors: [null],
      completed: 0,
      failed: 0,
      totalAudioSec: 0,
      sampleRate: 24000,
      status: 'cancelled',
      createdAt: 500,
      finishedAt: 600,
      chunks: [null],
      mp3Path: null,
    });

    const reloaded = createStore(tmpDir);
    const jobs = await reloaded.loadPersistedJobs();
    expect(jobs.map((j) => [j.id, j.status])).toEqual([
      ['job-run-2', 'interrupted'],
      ['job-done-1', 'done'],
    ]);
    const doneJob = jobs.find((j) => j.id === 'job-done-1');
    expect(doneJob.mp3Path).toBe(mp3Path);
  });

  it('scans valid chunk-*.pcm and chunk-*.wav on disk, rejects corrupt/temp chunks, and preserves done jobs with mp3Path', async () => {
    // 1. Mid-book interrupted Kokoro job with valid PCM on chunk 0, corrupt/temp on 1 & 2
    const pcmDir = await store.ensureJobDir('job-pcm-scan');
    // 48000 bytes = 24000 int16 samples = 1.0s at 24kHz
    await writeFile(join(pcmDir, 'chunk-00000.pcm'), Buffer.alloc(48000, 1));
    await writeFile(join(pcmDir, 'chunk-00001.pcm'), Buffer.alloc(0)); // zero-byte -> unlink
    await writeFile(join(pcmDir, 'chunk-00002.pcm'), Buffer.alloc(3)); // odd byte length -> unlink
    await writeFile(join(pcmDir, 'chunk-00003.pcm.tmp'), Buffer.alloc(100)); // leftover tmp -> unlink
    await store.saveJobMeta({
      id: 'job-pcm-scan',
      dir: pcmDir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Mid Book PCM',
      pdfName: 'Mid.pdf',
      sentences: ['Zero.', 'One.', 'Two.', 'Three.'],
      state: ['pending', 'pending', 'pending', 'pending'],
      errors: [null, null, null, null],
      completed: 0,
      failed: 0,
      totalAudioSec: 0,
      sampleRate: 24000,
      status: 'running',
      createdAt: 4000,
      finishedAt: null,
      chunks: [null, null, null, null],
      mp3Path: null,
    });

    // 2. Mid-book fast-tts job with valid WAV on chunk 0 and invalid WAV on chunk 1
    const wavDir = await store.ensureJobDir('job-wav-scan');
    const wavData = Buffer.alloc(24000, 2); // 0.5s at 24kHz
    const validWav = Buffer.concat([buildWavHeader(wavData.byteLength, 24000), wavData]);
    await writeFile(join(wavDir, 'chunk-00000.wav'), validWav);
    await writeFile(join(wavDir, 'chunk-00001.wav'), Buffer.from('not-a-wav'));
    await store.saveJobMeta({
      id: 'job-wav-scan',
      dir: wavDir,
      engine: 'fast',
      voice: 'af_heart',
      title: 'Mid Book WAV',
      pdfName: 'Wav.pdf',
      sentences: ['First.', 'Second.'],
      state: ['pending', 'failed'],
      errors: [null, 'transient'],
      completed: 0,
      failed: 1,
      totalAudioSec: 0,
      sampleRate: 24000,
      status: 'running',
      createdAt: 3000,
      finishedAt: null,
      chunks: [null, null],
      mp3Path: null,
    });

    // 3. Done job with mp3Path on disk and no chunk-* files keeps completed=5
    const doneDir = await store.ensureJobDir('job-done-mp3');
    const mp3Path = join(doneDir, 'output.mp3');
    await writeFile(mp3Path, Buffer.from('ID3-audio'));
    await store.saveJobMeta({
      id: 'job-done-mp3',
      dir: doneDir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Done MP3',
      pdfName: 'Done.pdf',
      sentences: ['A.', 'B.', 'C.', 'D.', 'E.'],
      state: ['done', 'done', 'done', 'done', 'done'],
      errors: [null, null, null, null, null],
      completed: 5,
      failed: 0,
      totalAudioSec: 12.5,
      sampleRate: 24000,
      status: 'done',
      createdAt: 2000,
      finishedAt: 2500,
      chunks: [],
      mp3Path,
    });

    const reloaded = createStore(tmpDir);
    const jobs = await reloaded.loadPersistedJobs();

    const pcmJob = jobs.find((j) => j.id === 'job-pcm-scan');
    expect(pcmJob.status).toBe('interrupted');
    expect(pcmJob.completed).toBe(1);
    expect(pcmJob.state).toEqual(['done', 'pending', 'pending', 'pending']);
    expect(pcmJob.totalAudioSec).toBeCloseTo(1.0, 2);
    await expect(access(join(pcmDir, 'chunk-00001.pcm'))).rejects.toThrow();
    await expect(access(join(pcmDir, 'chunk-00002.pcm'))).rejects.toThrow();
    await expect(access(join(pcmDir, 'chunk-00003.pcm.tmp'))).rejects.toThrow();

    const wavJob = jobs.find((j) => j.id === 'job-wav-scan');
    expect(wavJob.status).toBe('interrupted');
    expect(wavJob.completed).toBe(1);
    expect(wavJob.failed).toBe(0);
    expect(wavJob.state).toEqual(['done', 'pending']);
    expect(wavJob.totalAudioSec).toBeCloseTo(0.5, 2);
    await expect(access(join(wavDir, 'chunk-00001.wav'))).rejects.toThrow();

    const doneJob = jobs.find((j) => j.id === 'job-done-mp3');
    expect(doneJob.status).toBe('done');
    expect(doneJob.completed).toBe(5);
    expect(doneJob.mp3Path).toBe(mp3Path);
  });

  it('persists chapters, paragraphBreaks, sourceType, sourceUrl, annotations, and cleans up annotations on doc delete', async () => {
    await store.putLibraryDoc({
      id: 'doc-rich',
      name: 'Article.epub',
      textChunks: ['One.', 'Two.', 'Three.'],
      thumbnail: '',
      lastReadIndex: 1,
      totalSentences: 3,
      addedAt: 1000,
      chapters: [{ id: 'ch-1', title: 'Intro', startIndex: 0, endIndex: 3, level: 0, pageNumber: 1 }],
      paragraphBreaks: [0, 2],
      sourceType: 'epub',
      sourceUrl: 'https://example.com/book',
    });

    await store.upsertAnnotation('doc-rich', {
      id: 'ann-1',
      sentenceIndex: 1,
      kind: 'note',
      note: 'Great quote',
      sentenceText: 'Two.',
      chapterTitle: 'Intro',
    });
    await store.upsertAnnotation('doc-rich', {
      id: 'ann-2',
      sentenceIndex: 0,
      kind: 'bookmark',
      sentenceText: 'One.',
    });
    await store.deleteAnnotation('doc-rich', 'ann-2');

    const reloaded = createStore(tmpDir);
    const loadedDoc = await reloaded.getLibraryDoc('doc-rich');
    expect(loadedDoc.chapters).toEqual([
      { id: 'ch-1', title: 'Intro', startIndex: 0, endIndex: 3, level: 0, pageNumber: 1 },
    ]);
    expect(loadedDoc.paragraphBreaks).toEqual([0, 2]);
    expect(loadedDoc.sourceType).toBe('epub');
    expect(loadedDoc.sourceUrl).toBe('https://example.com/book');

    const anns = await reloaded.getAnnotationsDoc('doc-rich');
    expect(anns.items.map((a) => a.id)).toEqual(['ann-1']);
    expect(anns.deletedIds).toEqual(['ann-2']);

    // Deleting the library document also cleans up its annotations file
    await reloaded.deleteLibraryDoc('doc-rich');
    const afterDocDelete = await reloaded.getAnnotationsDoc('doc-rich');
    expect(afterDocDelete).toEqual({ items: [], deletedIds: [] });
  });

  it('rejects and unlinks 0-byte output.mp3 on boot and keeps mp3Path null', async () => {
    const dir = await store.ensureJobDir('job-zero-mp3');
    const mp3Path = join(dir, 'output.mp3');
    await writeFile(mp3Path, Buffer.alloc(0));
    await writeFile(join(dir, 'chunk-00000.pcm'), Buffer.alloc(4800, 1));
    await store.saveJobMeta({
      id: 'job-zero-mp3',
      dir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Zero MP3',
      pdfName: 'Zero.pdf',
      sentences: ['Hello.'],
      state: ['done'],
      errors: [null],
      completed: 1,
      failed: 0,
      totalAudioSec: 0.1,
      sampleRate: 24000,
      status: 'done',
      createdAt: 5000,
      finishedAt: 5100,
      chunks: [],
      mp3Path,
    });

    const reloaded = createStore(tmpDir);
    const jobs = await reloaded.loadPersistedJobs();
    const job = jobs.find((j) => j.id === 'job-zero-mp3');
    expect(job).toBeDefined();
    expect(job.mp3Path).toBeNull();
    expect(job.completed).toBe(1);
    await expect(access(mp3Path)).rejects.toThrow();
  });

  it('serializes concurrent saveJobMeta calls so later done snapshot is not overwritten by earlier running snapshot', async () => {
    const dir = await store.ensureJobDir('job-race-meta');
    const base = {
      id: 'job-race-meta',
      dir,
      engine: 'kokoro',
      voice: 'af_heart',
      title: 'Concurrent Meta',
      pdfName: 'Concurrent.pdf',
      sentences: ['One.', 'Two.'],
      errors: [null, null],
      sampleRate: 24000,
      createdAt: 6000,
      chunks: [null, null],
      mp3Path: null,
    };

    const p1 = store.saveJobMeta({
      ...base,
      state: ['done', 'pending'],
      completed: 1,
      failed: 0,
      totalAudioSec: 1,
      status: 'running',
      finishedAt: null,
    });
    const p2 = store.saveJobMeta({
      ...base,
      state: ['done', 'done'],
      completed: 2,
      failed: 0,
      totalAudioSec: 2,
      status: 'done',
      finishedAt: 7000,
    });

    await Promise.all([p1, p2]);

    const finalMeta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    expect(finalMeta.status).toBe('done');
    expect(finalMeta.completed).toBe(2);
    expect(finalMeta.finishedAt).toBe(7000);
  });

  it('keeps in-memory library cache coherent across puts, progress updates, deletes, and reloads', async () => {
    await store.putLibraryDoc({
      id: 'cached-1',
      name: 'First.pdf',
      textChunks: ['A.', 'B.', 'C.'],
      thumbnail: '',
      lastReadIndex: 0,
      totalSentences: 3,
      addedAt: 1000,
    });

    // Populate cache and verify callers cannot mutate internal cached entries.
    const firstList = await store.listLibrary();
    expect(firstList.documents).toHaveLength(1);
    firstList.documents[0].name = 'MUTATED';

    const cachedDoc = await store.getLibraryDoc('cached-1');
    expect(cachedDoc.name).toBe('First.pdf');

    await store.updateLibraryProgress('cached-1', 2, 2000);
    expect((await store.getLibraryDoc('cached-1')).lastReadIndex).toBe(2);

    await store.deleteLibraryDoc('cached-1');
    const afterDelete = await store.listLibrary();
    expect(afterDelete.documents).toHaveLength(0);
    expect(afterDelete.deletedIds).toEqual(['cached-1']);

    // Fresh store instance sees identical persisted state.
    const fresh = createStore(tmpDir);
    const freshList = await fresh.listLibrary();
    expect(freshList.documents).toHaveLength(0);
    expect(freshList.deletedIds).toEqual(['cached-1']);
  });
});
