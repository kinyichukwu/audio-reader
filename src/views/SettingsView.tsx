import { PronunciationEditor } from '../components/PronunciationEditor';
import { AudioFormatPicker, type FormatOptions } from '../components/AudioFormatPicker';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { clearTerminalJobs } from '../jobs';
import { WebAudioPlayer } from '../player';
import {
  TTSEngine,
  type ModelStatus,
  type ProgressEvent as TtsProgressEvent,
  type TTSBackendMode,
} from '../tts';
import { HIGHLIGHT_SWATCHES, VOICES, type Settings, type ThemeMode } from '../types';
import { Icon } from '../components/Icon';

const PREVIEW_SAMPLE = 'Hello! This is a voice preview from Auditory Architect.';

const THEME_OPTIONS: Array<{ id: ThemeMode; label: string; icon: string }> = [
  { id: 'light', label: 'Light', icon: 'light_mode' },
  { id: 'sepia', label: 'Sepia', icon: 'auto_stories' },
  { id: 'dark', label: 'Dark', icon: 'dark_mode' },
];

const STATUS_LABEL: Record<ModelStatus, string> = {
  idle: 'Not loaded yet',
  initializing: 'Downloading…',
  ready: 'Ready',
  error: 'Load failed',
};

const STATUS_COLOR: Record<ModelStatus, string> = {
  idle: 'text-on-surface-variant',
  initializing: 'text-secondary',
  ready: 'text-tertiary',
  error: 'text-error',
};

export const SettingsView: React.FC<{
  formatOptions: FormatOptions;
  ocr: 'vision' | 'tesseract' | null;
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  modelStatus: ModelStatus;
  modelProgress: TtsProgressEvent | null;
  onDeleteModel: () => void;
  lanUrl?: string | null;
  storedMb: number;
  hasTerminalJobs: boolean;
  serverAvailable: boolean;
  fastTtsAvailable: boolean;
  mlxGpuAvailable: boolean;
  onStopBookPlayback?: () => void;
}> = ({
  formatOptions,
  ocr,
  settings,
  onChange,
  modelStatus,
  modelProgress,
  onDeleteModel,
  lanUrl,
  storedMb,
  hasTerminalJobs,
  serverAvailable,
  fastTtsAvailable,
  mlxGpuAvailable,
  onStopBookPlayback,
}) => {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [previewVoiceId, setPreviewVoiceId] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<'idle' | 'loading' | 'playing'>('idle');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [rssCopied, setRssCopied] = useState(false);

  const previewPlayerRef = useRef<WebAudioPlayer | null>(null);
  const previewRunIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewRunIdRef.current += 1;
      previewPlayerRef.current?.dispose();
      previewPlayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!rssCopied) return;
    const t = window.setTimeout(() => setRssCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [rssCopied]);

  const stopPreview = useCallback(() => {
    previewRunIdRef.current += 1;
    previewPlayerRef.current?.stopAll();
    setPreviewVoiceId(null);
    setPreviewState('idle');
  }, []);

  const handlePreviewVoice = useCallback(
    async (voiceId: string, sample?: string) => {
      const previewId = sample !== undefined ? 'dictionary' : voiceId;
      if (previewVoiceId === previewId && previewState !== 'idle') {
        stopPreview();
        return;
      }

      onStopBookPlayback?.();
      previewRunIdRef.current += 1;
      const runId = previewRunIdRef.current;

      if (!previewPlayerRef.current) {
        previewPlayerRef.current = new WebAudioPlayer();
      }
      const player = previewPlayerRef.current;
      player.stopAll();
      player.unlock();

      setPreviewError(null);
      setPreviewVoiceId(previewId);
      setPreviewState('loading');

      try {
        const engine = TTSEngine.getInstance();
        if (engine.getStatus() !== 'ready') {
          await engine.loadModel(voiceId);
        }
        if (!mountedRef.current || previewRunIdRef.current !== runId) return;

        const blob = await engine.generate(sample ?? PREVIEW_SAMPLE, voiceId, settings.speed);
        if (!mountedRef.current || previewRunIdRef.current !== runId) return;

        const buffer = await player.decode(blob);
        if (!mountedRef.current || previewRunIdRef.current !== runId) return;

        setPreviewState('playing');
        await player.play(buffer, () => {
          if (!mountedRef.current || previewRunIdRef.current !== runId) return;
          setPreviewVoiceId(null);
          setPreviewState('idle');
        });
      } catch (err) {
        if (!mountedRef.current || previewRunIdRef.current !== runId) return;
        setPreviewVoiceId(null);
        setPreviewState('idle');
        setPreviewError(err instanceof Error ? err.message : 'Preview failed');
      }
    },
    [previewVoiceId, previewState, stopPreview, onStopBookPlayback, settings.speed],
  );

  const rssBaseUrl =
    lanUrl?.replace(/\/$/, '') ||
    (typeof window !== 'undefined' ? window.location.origin : '');
  const podcastRssUrl = rssBaseUrl ? `${rssBaseUrl}/api/podcast.xml` : '/api/podcast.xml';

  const handleCopyRss = async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(podcastRssUrl);
        setRssCopied(true);
      }
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="p-4 md:p-8 lg:p-12 max-w-5xl space-y-8 md:space-y-10">
      <div>
        <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">Preferences</h2>
        <p className="text-on-surface-variant mt-2 text-sm md:text-base">
          Tailor your auditory experience and reading interface.
        </p>
      </div>

      {lanUrl && (
        <div className="rounded-2xl bg-surface-container-lowest p-4 shadow-ambient">
          <div className="font-label text-sm font-semibold mb-3">Open on another device</div>
          <div className="flex items-center gap-4">
            <QRCodeSVG
              value={lanUrl}
              size={120}
              bgColor="transparent"
              fgColor="currentColor"
              className="rounded-lg"
            />
            <div>
              <p className="text-xs text-on-surface-variant font-label mb-1">Scan from your phone</p>
              <p className="text-sm font-mono break-all">{lanUrl}</p>
            </div>
          </div>
        </div>
      )}

      <PronunciationEditor
        rules={settings.pronunciations}
        onSave={pronunciations => onChange({ pronunciations })}
        onPreview={sample => void handlePreviewVoice(settings.voice, sample)}
        previewing={previewVoiceId === 'dictionary' ? previewState : 'idle'}
        error={previewError}
      />

      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Voice Preferences</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Choose the voice that best suits your listening style. Premium voices provide the most
            natural cadence on long reads.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-5">
          <div>
            <div className="flex items-center justify-between mb-2">
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                Voice Type ({VOICES.length} voices)
              </div>
              {previewError && (
                <span className="text-[11px] font-label text-error">{previewError}</span>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {VOICES.map((v) => {
                const selected = settings.voice === v.id;
                const isPreviewTarget = previewVoiceId === v.id;
                const isPreviewLoading = isPreviewTarget && previewState === 'loading';
                const isPreviewPlaying = isPreviewTarget && previewState === 'playing';
                return (
                  <div
                    key={v.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onChange({ voice: v.id })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onChange({ voice: v.id });
                      }
                    }}
                    className={`text-left p-4 rounded-xl transition-colors relative cursor-pointer ${
                      selected
                        ? 'bg-surface-container-lowest shadow-ambient'
                        : 'bg-surface-container hover:bg-surface-container-high'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold font-label text-sm flex items-center gap-2">
                          {v.name}{' '}
                          {v.tier && (
                            <span className="text-[9px] tracking-widest uppercase text-tertiary-container">
                              {v.tier}
                            </span>
                          )}
                          {selected && (
                            <Icon name="check_circle" className="text-secondary text-[16px]" />
                          )}
                        </div>
                        <div className="text-xs text-on-surface-variant mt-1">{v.description}</div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handlePreviewVoice(v.id);
                        }}
                        aria-label={
                          isPreviewPlaying
                            ? `Stop ${v.name} preview`
                            : isPreviewLoading
                              ? `Loading ${v.name} preview`
                              : `Preview ${v.name}`
                        }
                        className={`shrink-0 px-2.5 py-1 rounded-full font-label text-[11px] font-semibold flex items-center gap-1 transition-colors ${
                          isPreviewPlaying || isPreviewLoading
                            ? 'bg-secondary text-on-secondary'
                            : 'bg-surface-container-lowest text-on-surface hover:bg-secondary-container hover:text-on-secondary-container'
                        }`}
                      >
                        <Icon
                          name={
                            isPreviewLoading
                              ? 'hourglass_top'
                              : isPreviewPlaying
                                ? 'stop'
                                : 'play_arrow'
                          }
                          className={`text-[14px] ${isPreviewLoading ? 'animate-pulse' : ''}`}
                        />
                        <span>
                          {isPreviewLoading ? 'Loading' : isPreviewPlaying ? 'Stop' : 'Preview'}
                        </span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              <span>Speed</span>
              <span>{settings.speed.toFixed(2)}x</span>
            </div>
            <input
              type="range"
              min={0.5}
              max={2.5}
              step={0.05}
              value={settings.speed}
              onChange={(e) => onChange({ speed: parseFloat(e.target.value) })}
              className="scrubber w-full"
            />
          </div>

          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Auto-download format
            </div>
            <AudioFormatPicker {...formatOptions} />
            {!formatOptions.formats.includes('m4b') && (
              <p className="text-xs text-on-surface-variant mt-2">M4B requires Auto mode and a local server with ffmpeg.</p>
            )}
          </div>

          {fastTtsAvailable && (
            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Full-book export engine
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {(
                  [
                    {
                      id: 'kokoro' as const,
                      label: mlxGpuAvailable ? 'Kokoro (GPU + CPU)' : 'Kokoro (Neural)',
                    },
                    { id: 'fast' as const, label: 'macOS Fast' },
                  ]
                ).map((opt) => (
                  <button
                    key={opt.id}
                    onClick={() => onChange({ exportEngine: opt.id })}
                    className={`flex-1 py-1.5 rounded-full font-label text-xs transition-colors ${
                      (opt.id === 'fast'
                        ? settings.exportEngine === 'fast'
                        : settings.exportEngine !== 'fast')
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Reading Style</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Customize the visual feedback during audio playback to maintain your focus.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-5">
          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Reading Theme
            </div>
            <div className="flex bg-surface-container-lowest rounded-full p-1">
              {THEME_OPTIONS.map((opt) => {
                const active = settings.theme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onChange({ theme: opt.id })}
                    aria-pressed={active}
                    className={`flex-1 py-2 px-3 rounded-full font-label text-xs flex items-center justify-center gap-1.5 transition-colors ${
                      active
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    <Icon name={opt.icon} className="text-[16px]" />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            onClick={() => onChange({ autoScroll: !settings.autoScroll })}
            className="flex items-center justify-between w-full min-h-[44px] text-left"
          >
            <div>
              <div className="font-semibold font-label text-sm">Auto-scroll document</div>
              <div className="text-xs text-on-surface-variant mt-0.5">
                Keep the active sentence always in view.
              </div>
            </div>
            <div
              className={`shrink-0 w-12 h-7 rounded-full transition-colors relative ${
                settings.autoScroll ? 'bg-secondary' : 'bg-surface-container-highest'
              }`}
            >
              <div
                className={`absolute top-1 w-5 h-5 rounded-full bg-surface-container-lowest shadow transform transition-transform ${
                  settings.autoScroll ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </div>
          </button>

          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Active Highlight Color
            </div>
            <div className="flex gap-2 flex-wrap">
              {HIGHLIGHT_SWATCHES.map((sw) => {
                const selected = settings.highlightColor === sw.value;
                return (
                  <button
                    key={sw.label}
                    onClick={() => onChange({ highlightColor: sw.value })}
                    className={`w-11 h-11 rounded-full flex items-center justify-center transition-transform ${
                      selected
                        ? 'scale-110 ring-2 ring-secondary ring-offset-2 ring-offset-surface-container-low'
                        : ''
                    }`}
                    style={{ backgroundColor: sw.value }}
                    title={sw.label}
                  >
                    {selected && <Icon name="check" className="text-[16px] text-on-surface" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">TTS Backend</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Choose where synthesis runs. Auto uses the local Node server when running and falls back
            to the browser engine. Browser mode always runs in-browser — no server needed.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-3">
          {(
            [
              {
                value: 'auto' as const,
                label: 'Auto',
                description: 'Use local server when running, browser engine as fallback',
              },
              {
                value: 'browser' as const,
                label: 'Browser (WebGPU / WASM)',
                description:
                  'Always run in-browser — no server needed. First use downloads ~88 MB model.',
              },
            ] satisfies Array<{ value: TTSBackendMode; label: string; description: string }>
          ).map(({ value, label, description }) => {
            const selected = settings.ttsBackend === value;
            return (
              <button
                key={value}
                onClick={() => onChange({ ttsBackend: value })}
                className={`w-full text-left p-4 rounded-xl transition-colors relative ${
                  selected
                    ? 'bg-surface-container-lowest shadow-ambient'
                    : 'bg-surface-container hover:bg-surface-container-high'
                }`}
              >
                <div className="flex items-center gap-3">
                  <div
                    className={`w-4 h-4 rounded-full border-2 shrink-0 flex items-center justify-center ${
                      selected ? 'border-secondary' : 'border-on-surface-variant'
                    }`}
                  >
                    {selected && <div className="w-2 h-2 rounded-full bg-secondary" />}
                  </div>
                  <div>
                    <div className="font-semibold font-label text-sm">{label}</div>
                    <div className="text-xs text-on-surface-variant mt-0.5">{description}</div>
                    {value === 'browser' && selected && (
                      <div
                        className={`text-xs mt-1 font-label ${
                          typeof navigator !== 'undefined' && 'gpu' in navigator
                            ? 'text-tertiary'
                            : 'text-on-surface-variant'
                        }`}
                      >
                        {typeof navigator !== 'undefined' && 'gpu' in navigator
                          ? 'WebGPU detected — best performance'
                          : 'WebGPU not available — will use WASM (slower)'}
                      </div>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
          {settings.ttsBackend === 'browser' && modelStatus === 'initializing' && modelProgress && (
            <div className="mt-2 space-y-1">
              <div className="flex justify-between text-[11px] font-label text-on-surface-variant">
                <span>Downloading model…</span>
                <span>{Math.round(modelProgress.fraction * 100)}%</span>
              </div>
              <div className="h-1.5 bg-surface-container rounded-full overflow-hidden">
                <div
                  className="h-full bg-secondary rounded-full transition-all duration-300"
                  style={{ width: `${Math.round(modelProgress.fraction * 100)}%` }}
                />
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Voice Model</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Kokoro-82M neural voice (~88 MB shared weights, 28 voices) runs on your local server or
            entirely in-browser via WebGPU/WebAssembly.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-4">
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                modelStatus === 'ready'
                  ? 'bg-tertiary-container/40'
                  : modelStatus === 'initializing'
                    ? 'bg-secondary-container'
                    : modelStatus === 'error'
                      ? 'bg-error-container/40'
                      : 'bg-surface-container'
              }`}
            >
              <Icon
                name={
                  modelStatus === 'ready'
                    ? 'check_circle'
                    : modelStatus === 'initializing'
                      ? 'downloading'
                      : modelStatus === 'error'
                        ? 'error_outline'
                        : 'cloud_download'
                }
                className={`text-[20px] ${STATUS_COLOR[modelStatus]} ${
                  modelStatus === 'initializing' ? 'animate-pulse' : ''
                }`}
              />
            </div>
            <div className="min-w-0">
              <div className="font-semibold font-label text-sm">
                Kokoro-82M · {VOICES.find((v) => v.id === settings.voice)?.name ?? 'Voice'}
              </div>
              <div className={`text-xs font-label mt-0.5 ${STATUS_COLOR[modelStatus]}`}>
                {STATUS_LABEL[modelStatus]}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            {[
              { label: 'Scanned PDFs', value: ocr === 'vision' ? 'Apple Vision' : ocr === 'tesseract' ? 'Tesseract' : 'OCR unavailable' },
              { label: 'Browser cache', value: 'IndexedDB (transformers-cache)' },
              { label: 'Model size', value: '~88 MB shared + ~510 KB / voice' },
              {
                label: 'Active runtime',
                value:
                  settings.ttsBackend === 'browser'
                    ? 'In-browser (WebGPU / WASM)'
                    : serverAvailable
                      ? mlxGpuAvailable
                        ? 'Local server (MLX GPU + CPU)'
                        : 'Local server (ONNX CPU)'
                      : 'In-browser fallback (WebGPU / WASM)',
              },
            ].map((row) => (
              <div
                key={row.label}
                className="flex justify-between items-center py-1 border-b border-surface-container last:border-0"
              >
                <span className="text-xs text-on-surface-variant font-label">{row.label}</span>
                <span className="text-xs font-label font-medium">{row.value}</span>
              </div>
            ))}
          </div>

          {modelStatus === 'ready' &&
            (confirmDelete ? (
              <div className="flex items-center gap-3 p-3 rounded-xl bg-error-container/30">
                <span className="flex-1 text-xs font-label text-on-surface">
                  Clear cached browser model weights? They will re-download on next browser-mode use.
                </span>
                <button
                  onClick={() => {
                    setConfirmDelete(false);
                    onDeleteModel();
                  }}
                  className="px-3 py-1.5 rounded-full bg-error text-on-primary text-xs font-semibold font-label hover:opacity-90 active:scale-95 transition"
                >
                  Delete
                </button>
                <button
                  onClick={() => setConfirmDelete(false)}
                  className="px-3 py-1.5 rounded-full bg-surface-container text-on-surface text-xs font-semibold font-label hover:bg-surface-container-high active:scale-95 transition"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmDelete(true)}
                className="flex items-center gap-2 text-sm font-label text-on-surface-variant hover:text-error transition-colors min-h-[44px]"
              >
                <Icon name="delete_outline" className="text-[18px]" />
                Clear cached browser weights
              </button>
            ))}
        </div>
      </section>

      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Audio Storage</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Browser-cached synthesis chunks live in IndexedDB. Clearing finished jobs frees both
            browser and server storage.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-4">
          <div className="text-sm text-on-surface-variant font-label">
            Audio stored in browser:{' '}
            <span className="font-semibold text-on-surface">{storedMb.toFixed(1)} MB</span>
          </div>
          {hasTerminalJobs && (
            <button
              onClick={() => clearTerminalJobs().catch(console.error)}
              className="bg-error-container text-on-error-container rounded-full px-4 py-2 text-sm font-label hover:opacity-80 transition-opacity"
            >
              Clear done jobs
            </button>
          )}
        </div>
      </section>

      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Private Podcast RSS Feed</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Subscribe from Apple Podcasts, Overcast, or Pocket Casts on your local network to
            listen to completed audiobooks automatically.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-3">
          <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
            Feed URL
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="flex-1 min-w-0 rounded-xl bg-surface-container-lowest px-3.5 py-2.5 flex items-center gap-2">
              <Icon name="rss_feed" className="text-[18px] text-secondary shrink-0" />
              <code className="text-xs font-mono truncate text-on-surface">{podcastRssUrl}</code>
            </div>
            <button
              type="button"
              onClick={() => void handleCopyRss()}
              className="px-4 py-2.5 rounded-full bg-secondary text-on-secondary font-label text-xs font-semibold flex items-center justify-center gap-1.5 hover:scale-[.98] transition-transform shrink-0"
            >
              <Icon name={rssCopied ? 'check' : 'content_copy'} className="text-[16px]" />
              <span>{rssCopied ? 'Copied!' : 'Copy URL'}</span>
            </button>
          </div>
        </div>
      </section>

      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">About</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            This instance runs entirely on your own hardware. No document leaves your network.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-secondary-container flex items-center justify-center">
              <Icon name="hub" className="text-secondary" />
            </div>
            <div>
              <div className="font-semibold">Local-First Runtime</div>
              <div className="text-xs text-on-surface-variant font-label">
                PDF parsing runs in your browser; AI narration runs on your local server or
                in-browser — no cloud, no accounts.
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
