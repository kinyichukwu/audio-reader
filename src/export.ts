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
import { concatPcm, encodeWav, downloadBlob, filenameFromPdfName } from './audio';

export interface ExportProgress {
  /** Sentences completed so far. */
  done: number;
  /** Best-estimate total sentence count (pre-flight from text chunks). */
  total: number;
  /** 0–1 */
  fraction: number;
  /** The most recent sentence synthesized — useful for "now reading:" UI. */
  currentText?: string;
  /** Cumulative audio seconds generated — shows projected file length. */
  audioSeconds: number;
}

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
}

export interface ExportOptions {
  /** Pre-chunked sentences (already produced by pdf parsing). Joined with spaces before streaming. */
  textChunks: string[];
  /** PDF original filename — used as the download stem. */
  pdfName: string;
  /** Voice to synthesize with. Defaults to engine's current voice. */
  voiceId?: VoiceId;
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

  for await (const { pcm, sentence } of engine.stream(
    text,
    resolvedVoice,
    isCancelled,
  )) {
    pcmChunks.push(pcm);
    audioSamples += pcm.length;
    done += 1;

    onProgress?.({
      done,
      total,
      fraction: Math.min(1, done / total),
      currentText: sentence,
      audioSeconds: audioSamples / KOKORO_SAMPLE_RATE,
    });

    if (isCancelled?.()) { cancelled = true; break; }
  }

  // Final flush to 100% if we completed naturally (sentence count vs.
  // chunk count may differ — Kokoro may re-split mid-paragraph).
  if (!cancelled) {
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

  const combined = concatPcm(pcmChunks, KOKORO_SAMPLE_RATE, sentenceGapMs);
  const blob = encodeWav(combined, KOKORO_SAMPLE_RATE);
  const filename = filenameFromPdfName(pdfName, '.wav');

  return {
    blob,
    filename,
    durationSeconds: combined.length / KOKORO_SAMPLE_RATE,
    sizeBytes: blob.size,
    cancelled,
  };
}

/** Convenience: export then trigger download in one call. */
export async function exportAndDownload(opts: ExportOptions): Promise<ExportResult> {
  const result = await exportDocumentAudio(opts);
  downloadBlob(result.blob, result.filename);
  return result;
}
