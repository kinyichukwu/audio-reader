import React, { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { clearTerminalJobs } from '../jobs';
import type { ModelStatus, ProgressEvent as TtsProgressEvent, TTSBackendMode } from '../tts';
import { HIGHLIGHT_SWATCHES, VOICES, type Settings } from '../types';
import { Icon } from '../components/Icon';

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
}> = ({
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
}) => {
  const [confirmDelete, setConfirmDelete] = useState(false);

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
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Voice Type
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {VOICES.map((v) => {
                const selected = settings.voice === v.id;
                return (
                  <button
                    key={v.id}
                    onClick={() => onChange({ voice: v.id })}
                    className={`text-left p-4 rounded-xl transition-colors relative ${
                      selected
                        ? 'bg-surface-container-lowest shadow-ambient'
                        : 'bg-surface-container hover:bg-surface-container-high'
                    }`}
                  >
                    <div className="font-semibold font-label text-sm flex items-center gap-2">
                      {v.name}{' '}
                      {v.tier && (
                        <span className="text-[9px] tracking-widest uppercase text-tertiary-container">
                          {v.tier}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-on-surface-variant mt-1">{v.description}</div>
                    {selected && (
                      <Icon
                        name="check_circle"
                        className="absolute top-3 right-3 text-secondary text-[18px]"
                      />
                    )}
                  </button>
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
            <div className="flex bg-surface-container-lowest rounded-full p-1">
              {(['mp3', 'wav'] as const).map((fmt) => (
                <button
                  key={fmt}
                  onClick={() => onChange({ preferredFormat: fmt })}
                  className={`flex-1 py-1.5 rounded-full font-label text-xs transition-colors ${
                    settings.preferredFormat === fmt
                      ? 'bg-secondary text-on-secondary font-semibold'
                      : 'text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  {fmt === 'wav' ? 'WAV (lossless)' : 'MP3 (10× smaller, fast)'}
                </button>
              ))}
            </div>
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
