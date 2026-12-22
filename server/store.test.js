// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { beforeEach, afterEach, describe, it, expect } from 'vitest';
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
});
