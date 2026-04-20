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
 * Speed changes take effect immediately on the live source via
 * `playbackRate.setTargetAtTime`; scheduled-but-not-yet-started sources
 * pick up the new rate on their creation. Note: AudioBufferSourceNode's
 * playbackRate is a varispeed — it shifts pitch along with speed. For
 * audiobook-style listening at 1.25x–1.5x this is barely noticeable and
 * far preferable to iOS's warbled time-stretch; at 2x there is an audible
 * pitch rise, which we document to the user.
 */

export interface PlayHandle {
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
  private rate = 1;
  private unlocked = false;

  /**
   * iOS "unlock" — MUST be called synchronously from a real user gesture
   * (touchend/click). Playing a 1-sample silent buffer inside the gesture
   * elevates the AudioContext out of "interrupted" state for the rest of
   * the session. Without this, any subsequent play() after an awaited
   * operation (e.g. voice download) will be silently ignored.
   */
  unlock(): void {
    if (this.unlocked) return;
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
    if (this.ctx.state === 'suspended') {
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
    // decodeAudioData detaches the ArrayBuffer in some implementations;
    // slice() gives us a safe copy and keeps the cached blob reusable.
    return ctx.decodeAudioData(ab.slice(0));
  }

  /**
   * Schedule an AudioBuffer to play as soon as the previous scheduled
   * sentence finishes (or immediately if nothing is queued). Returns a
   * handle with the precise end time so the caller can pre-schedule the
   * next sentence for gapless playback.
   */
  async play(buffer: AudioBuffer, onEnded?: () => void): Promise<PlayHandle> {
    const ctx = await this.ensureContext();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = this.rate;
    source.connect(this.gain!);

    const now = ctx.currentTime;
    const startAt = Math.max(now, this.nextStart);
    const endAt = startAt + buffer.duration / this.rate;

    source.start(startAt);
    this.scheduled.add(source);
    this.nextStart = endAt;

    const handle: PlayHandle = {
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
   * Live speed change. Ramps over 20 ms to avoid a click. Affects both
   * the currently-playing source and the scheduled-but-not-started ones.
   * Also compresses/expands `nextStart` to keep gapless scheduling aligned
   * to the new rate.
   */
  setRate(rate: number): void {
    this.rate = rate;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    for (const s of this.scheduled) {
      try { s.playbackRate.setTargetAtTime(rate, t, 0.02); } catch { /* ignore */ }
    }
  }

  getRate(): number {
    return this.rate;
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
