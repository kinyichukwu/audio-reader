/**
 * WebAudioPlayer — precise, low-latency sentence playback for TTS.
 *
 * Why not HTMLAudioElement? Because on mobile Safari and Android Chrome
 * tabs, routing a blob URL through <audio>:
 *   • forces each sentence through the platform's codec pipeline with an
 *     extra resampling stage (audible low-pass + aliasing on voice)
 *   • adds 100–300 ms of decode-start latency (audible gaps between
 *     sentences)
 *   • invokes iOS AVFoundation's time-stretcher at non-1x playback rate,
 *     which warbles on vocal content
 *   • pauses silently when the screen locks (tab-mode only)
 *
 * Web Audio via AudioBufferSourceNode fixes all four. The device's native
 * resampler (used implicitly when buffer sample-rate != destination rate)
 * is the same one the OS uses for music playback — indistinguishable from
 * "real" audio.
 *
 * Scheduling: each sentence is started at `max(ctx.currentTime,
 * previousEndTime)`. When the blob for sentence N+1 is decoded and
 * scheduled before N has finished, the two play back-to-back with
 * sample-accurate continuity (zero gap).
 *
 * Playback rate: always plays at native `playbackRate = 1`. Speed
 * adjustments are synthesized directly by Kokoro (`tts.generate(..., { speed })`
 * and MLX `speed=`) rather than varispeed-resampling in Web Audio,
 * eliminating pitch distortion ("chipmunk" voices) at 1.5x–2.5x.
 */

export interface PlayHandle {
  /** Playback offset inside this buffer, excluding any time spent queued. */
  position: () => number;
  /** Sample-accurate time (in ctx.currentTime space) when this source ends. */
  endTime: number;
  /** Stop this source and detach listeners. Idempotent. */
  stop: () => void;
  /** Node identity — useful for unhooking onended callbacks. */
  source: AudioBufferSourceNode;
}

export class WebAudioPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private scheduled = new Set<AudioBufferSourceNode>();
  private nextStart = 0;
  private unlocked = false;

  get currentTime(): number {
    return this.ctx?.currentTime ?? 0;
  }

  /**
   * iOS "unlock" — MUST be called synchronously from a real user gesture
   * (touchend/click). Playing a 1-sample silent buffer inside the gesture
   * elevates the AudioContext out of "interrupted" state for the rest of
   * the session. Without this, any subsequent play() after an awaited
   * operation (e.g. voice download) will be silently ignored.
   */
  unlock(): void {
    if (this.unlocked && this.ctx?.state === 'running') return;
    try {
      // @ts-expect-error: webkitAudioContext for older iOS
      const AC: typeof AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!this.ctx) {
        this.ctx = new AC();
        this.gain = this.ctx.createGain();
        this.gain.gain.value = 1;
        this.gain.connect(this.ctx.destination);
      }
      // Resume + play a 1-sample silent buffer to fully satisfy iOS.
      this.ctx.resume().catch(() => { /* ignore */ });
      const silent = this.ctx.createBuffer(1, 1, 22050);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.gain!);
      try { src.start(0); } catch { /* ignore */ }
      this.unlocked = true;
    } catch { /* unsupported — playback will fail loudly later */ }
  }

  /** Lazily create the AudioContext (must be called from a user gesture on iOS). */
  async ensureContext(): Promise<AudioContext> {
    if (!this.ctx) {
      // @ts-expect-error: webkitAudioContext for older iOS
      const AC: typeof AudioContext = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = 1;
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state !== 'running') {
      try { await this.ctx.resume(); } catch { /* ignore */ }
    }
    return this.ctx;
  }

  /**
   * Decode a WAV blob into an AudioBuffer. Cheap (few ms for a sentence),
   * callers may cache the result if they want to avoid repeat work.
   */
  async decode(blob: Blob): Promise<AudioBuffer> {
    const ctx = await this.ensureContext();
    const ab = await blob.arrayBuffer();
    // Blob.arrayBuffer() already returns a fresh, detachable buffer.
    return ctx.decodeAudioData(ab);
  }

  /**
   * Schedule an AudioBuffer to play as soon as the previous scheduled
   * sentence finishes (or immediately if nothing is queued). Returns a
   * handle with the precise end time so the caller can pre-schedule the
   * next sentence for gapless playback.
   */
  async play(buffer: AudioBuffer, onEnded?: () => void, offset = 0, signal?: AbortSignal): Promise<PlayHandle> {
    const ctx = await this.ensureContext();
    if (signal?.aborted) throw new DOMException('Playback stopped', 'AbortError');
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    // Always keep AudioBufferSourceNode playbackRate at 1: speed is baked
    // into Kokoro's synthesis output so faster reading never shifts pitch.
    source.playbackRate.value = 1;
    source.connect(this.gain!);

    const now = ctx.currentTime;
    const startAt = Math.max(now, this.nextStart);
    const from = Math.max(0, Math.min(buffer.duration, offset));
    const endAt = startAt + buffer.duration - from;

    source.start(startAt, from);
    this.scheduled.add(source);
    this.nextStart = endAt;

    const handle: PlayHandle = {
      position: () => Math.min(buffer.duration, from + Math.max(0, ctx.currentTime - startAt)),
      endTime: endAt,
      source,
      stop: () => {
        if (!this.scheduled.has(source)) return;
        this.scheduled.delete(source);
        try { source.onended = null; source.stop(); } catch { /* ignore — may have ended already */ }
        try { source.disconnect(); } catch { /* ignore */ }
      },
    };

    source.onended = () => {
      this.scheduled.delete(source);
      onEnded?.();
    };

    return handle;
  }

  /** Stop everything currently scheduled. Resets the chain so the next play starts immediately. */
  stopAll(): void {
    for (const s of this.scheduled) {
      try { s.onended = null; s.stop(); } catch { /* ignore */ }
      try { s.disconnect(); } catch { /* ignore */ }
    }
    this.scheduled.clear();
    if (this.ctx) this.nextStart = this.ctx.currentTime;
  }

  /**
   * Kept for public API compatibility. Playback rate on AudioBufferSourceNode
   * is always pinned to 1 because Kokoro synthesizes speech natively at the
   * requested speed without varispeed pitch distortion.
   */
  setRate(_rate: number): void {
    // Intentional no-op: pitch-free speed is handled at TTS synthesis time.
  }

  getRate(): number {
    return 1;
  }

  /**
   * Whether playback is currently active. Useful for UI state sync when
   * the AudioContext gets suspended by the OS (e.g. interruption by a
   * phone call).
   */
  isPlaying(): boolean {
    return this.ctx?.state === 'running' && this.scheduled.size > 0;
  }

  /** Tear down. The AudioContext is intentionally left alive so the next play is instant. */
  dispose(): void {
    this.stopAll();
  }
}
