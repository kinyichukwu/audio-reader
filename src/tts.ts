/**
 * TTSEngine — thin wrapper around the browser's built-in SpeechSynthesis API.
 *
 * No model download, no worker, no WebGPU/WASM — uses whatever voices the
 * operating system provides (iOS Siri, macOS Premium, Android Google TTS,
 * Windows Natural voices, etc.).
 *
 * Usage:
 *   const engine = TTSEngine.getInstance();
 *   await engine.ready();                      // waits for voice list
 *   engine.getVoices();                        // list available voices
 *   engine.speak(text, { voiceURI, rate, pitch, onEnd, onError });
 *   engine.cancel();
 */
export interface VoiceInfo {
  /** Unique identifier — SpeechSynthesisVoice.voiceURI */
  id: string;
  /** Display name (e.g. "Samantha", "Google US English") */
  name: string;
  /** BCP-47 language tag (e.g. "en-US") */
  lang: string;
  /** True if the voice runs offline on the device */
  localService: boolean;
  /** True if the voice name suggests enhanced/premium/neural quality */
  premium: boolean;
}

export interface SpeakOptions {
  voiceURI?: string;
  rate?: number;   // 0.1–10, default 1
  pitch?: number;  // 0–2,    default 1
  onEnd?: () => void;
  onError?: (err: Error) => void;
}

const PREMIUM_RE = /premium|enhanced|neural|natural|siri|novelty/i;

export class TTSEngine {
  private static _instance: TTSEngine | null = null;
  private voicesReady: Promise<void>;

  private constructor() {
    this.voicesReady = new Promise<void>((resolve) => {
      if (!('speechSynthesis' in window)) { resolve(); return; }
      const existing = window.speechSynthesis.getVoices();
      if (existing.length > 0) { resolve(); return; }
      const handler = () => {
        window.speechSynthesis.removeEventListener('voiceschanged', handler);
        resolve();
      };
      window.speechSynthesis.addEventListener('voiceschanged', handler);
      // Safety net — some browsers fire the event inconsistently
      setTimeout(resolve, 1500);
    });
  }

  static getInstance(): TTSEngine {
    if (!TTSEngine._instance) TTSEngine._instance = new TTSEngine();
    return TTSEngine._instance;
  }

  /** True if the browser supports SpeechSynthesis at all. */
  static isSupported(): boolean {
    return typeof window !== 'undefined' && 'speechSynthesis' in window;
  }

  /** Resolves once the voice list is populated (or after a 1.5s safety timeout). */
  ready(): Promise<void> {
    return this.voicesReady;
  }

  /** English voices, sorted so premium/enhanced/neural appear first. */
  getVoices(): VoiceInfo[] {
    if (!TTSEngine.isSupported()) return [];
    return window.speechSynthesis
      .getVoices()
      .filter((v) => v.lang.toLowerCase().startsWith('en'))
      .map((v) => ({
        id: v.voiceURI,
        name: v.name,
        lang: v.lang,
        localService: v.localService,
        premium: PREMIUM_RE.test(v.name),
      }))
      .sort((a, b) => {
        if (a.premium !== b.premium) return a.premium ? -1 : 1;
        if (a.localService !== b.localService) return a.localService ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  /** Returns the best voice id to use as a default — first premium, else first available. */
  getDefaultVoiceId(): string | undefined {
    const voices = this.getVoices();
    return voices[0]?.id;
  }

  /** Speak a single chunk of text. Cancels anything currently queued. */
  speak(text: string, opts: SpeakOptions = {}): void {
    if (!TTSEngine.isSupported()) {
      opts.onError?.(new Error('SpeechSynthesis not supported in this browser.'));
      return;
    }
    // Always cancel to avoid queue buildup across sentences.
    window.speechSynthesis.cancel();

    const utter = new SpeechSynthesisUtterance(text);
    if (opts.voiceURI) {
      const match = window.speechSynthesis
        .getVoices()
        .find((v) => v.voiceURI === opts.voiceURI);
      if (match) utter.voice = match;
    }
    if (typeof opts.rate === 'number')  utter.rate  = Math.max(0.1, Math.min(10, opts.rate));
    if (typeof opts.pitch === 'number') utter.pitch = Math.max(0, Math.min(2, opts.pitch));
    utter.onend   = () => opts.onEnd?.();
    utter.onerror = (e) => {
      // "canceled" / "interrupted" aren't real errors for our flow
      if (e.error === 'canceled' || e.error === 'interrupted') return;
      opts.onError?.(new Error(e.error || 'SpeechSynthesis error'));
    };

    window.speechSynthesis.speak(utter);
  }

  /** Stop any current or queued speech. */
  cancel(): void {
    if (TTSEngine.isSupported()) window.speechSynthesis.cancel();
  }
}
