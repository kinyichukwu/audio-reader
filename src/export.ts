/**
 * export.ts — full-document synthesis → downloadable audio file.
 *
 * This is the primary flow for the app: the user uploads a PDF, we
 * synthesize the whole thing with Kokoro, and hand them back a WAV
 * they can save and play in their native OS audio player. That
 * sidesteps every mobile-browser audio pipeline issue (codec
 * resampling, AVFoundation time-stretcher warble, lock-screen
 * interrupts, tab memory reclamation) by getting out of the way.
 *
 * Design notes:
 *   • We stream chunks via `TTSEngine.stream()` so progress updates
 *     feel alive even on a 50-page PDF, and we can cancel cleanly.
 *   • PCM chunks are collected in a simple array — peak memory is
 *     roughly (total audio seconds × 24 000 × 4 bytes). An hour of
 *     audio is ~350 MB of Float32 while synthesizing; desktop-fine,
 *     not something we'd attempt on a phone browser.
 *   • WAV is chosen over MP3 for zero extra dependencies and universal
 *     native-player support. Swap in lamejs if file size matters.
 */
import { TTSEngine, normalizeVoiceId, KOKORO_SAMPLE_RATE, type VoiceId } from './tts';
import { encodeWavFromChunks, downloadBlob, filenameFromPdfName } from './audio';
import type { ExportProgress } from './types';

export type { ExportProgress };

export interface ExportResult {
  /** Finished WAV blob. */
  blob: Blob;
  /** Suggested filename the caller can pass to downloadBlob(). */
  filename: string;
  /** Total audio seconds. */
  durationSeconds: number;
  /** Byte size of the WAV. */
  sizeBytes: number;
  /** True if the run was cancelled; `blob` contains partial audio up to the cut. */
  cancelled: boolean;
  /**
   * True if the run stopped early for ANY reason — user cancellation
   * (`cancelled` also true) or a mid-stream synthesis error (`error` set).
   * `blob` contains the audio collected up to the stop point.
   */
  partial: boolean;
  /** Message of the mid-stream error that ended the run early, if any. */
  error?: string;
}

export interface ExportOptions {
  /** Pre-chunked sentences (already produced by pdf parsing). Joined with spaces before streaming. */
  textChunks: string[];
  /** PDF original filename — used as the download stem. */
  pdfName: string;
  /** Voice to synthesize with. Defaults to engine's current voice. */
  voiceId?: VoiceId;
  /** Native Kokoro synthesis speed [0.5, 2.5]. */
  speed?: number;
  /** Called after every sentence. */
  onProgress?: (p: ExportProgress) => void;
  /** Polled between sentences; return true to stop early. */
  isCancelled?: () => boolean;
  /** Gap between sentences (ms). Default 150 ms — comfortable for prose. */
  sentenceGapMs?: number;
}

/**
 * Run a whole-document synthesis. Resolves with a WAV blob + filename;
 * the caller can then hand them to `downloadBlob()` to save to disk.
 *
 * Why we don't call downloadBlob here: keeping I/O out of the core
 * lets the UI decide (e.g. show a "Save" button, offer re-download,
 * email, share). Also keeps this module testable.
 */
export async function exportDocumentAudio(opts: ExportOptions): Promise<ExportResult> {
  const {
    textChunks,
    pdfName,
    voiceId,
    speed,
    onProgress,
    isCancelled,
    sentenceGapMs = 150,
  } = opts;

  const engine = TTSEngine.getInstance();
  if (engine.getStatus() !== 'ready') {
    throw new Error('TTS engine is not ready. Load the model first.');
  }

  // Join the pre-split sentences back together — Kokoro's own splitter
  // handles final sentence boundaries, and passing a single string keeps
  // prosody across paragraph transitions better than calling generate()
  // per sentence (each call re-primes the style embedding).
  const text = textChunks.join(' ').replace(/\s+/g, ' ').trim();
  const total = Math.max(1, textChunks.length);

  const resolvedVoice = normalizeVoiceId(voiceId ?? engine.getCurrentVoiceId());
  const pcmChunks: Float32Array[] = [];
  let audioSamples = 0;
  let done = 0;
  let cancelled = false;
  const startedAt = Date.now();

  let streamError: string | undefined;

  try {
    for await (const { pcm, sentence } of engine.stream(
      text,
      resolvedVoice,
      isCancelled,
      speed,
    )) {
      pcmChunks.push(pcm);
      audioSamples += pcm.length;
      done += 1;

      let etaSeconds: number | undefined;
      if (done >= 2 && done < total) {
        const elapsedSec = (Date.now() - startedAt) / 1000;
        if (elapsedSec > 0) {
          etaSeconds = Math.max(1, Math.round((elapsedSec / done) * (total - done)));
        }
      }

      onProgress?.({
        done,
        total,
        fraction: Math.min(1, done / total),
        currentText: sentence,
        audioSeconds: audioSamples / KOKORO_SAMPLE_RATE,
        etaSeconds,
      });

      if (isCancelled?.()) { cancelled = true; break; }
    }
  } catch (err) {
    // Mid-stream failure (network/backend death partway through). If we
    // already have synthesized audio, salvage it as a partial result
    // instead of throwing away everything that succeeded. With nothing
    // collected there is nothing to salvage — propagate the error.
    if (pcmChunks.length === 0) throw err;
    streamError = err instanceof Error ? err.message : String(err);
  }

  // Final flush to 100% if we completed naturally (sentence count vs.
  // chunk count may differ — Kokoro may re-split mid-paragraph).
  if (!cancelled && !streamError) {
    onProgress?.({
      done: total,
      total,
      fraction: 1,
      audioSeconds: audioSamples / KOKORO_SAMPLE_RATE,
    });
  }

  if (pcmChunks.length === 0) {
    throw new Error('No audio was generated.');
  }

  const blob = await encodeWavFromChunks(pcmChunks, KOKORO_SAMPLE_RATE, sentenceGapMs);
  const filename = filenameFromPdfName(pdfName, '.wav');
  const durationSeconds = (blob.size - 44) / 2 / KOKORO_SAMPLE_RATE;

  return {
    blob,
    filename,
    durationSeconds,
    sizeBytes: blob.size,
    cancelled,
    partial: cancelled || streamError !== undefined,
    error: streamError,
  };
}

/** Convenience: export then trigger download in one call. */
export async function exportAndDownload(opts: ExportOptions): Promise<ExportResult> {
  const result = await exportDocumentAudio(opts);
  downloadBlob(result.blob, result.filename);
  return result;
}
