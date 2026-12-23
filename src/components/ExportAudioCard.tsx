import React from 'react';
import type { ExportProgress } from '../export';
import { formatEta, type JobEngine } from '../jobs';
import { Icon } from './Icon';

export const ExportAudioCard: React.FC<{
  exporting: boolean;
  exportProgress: ExportProgress | null;
  onGenerate: () => void;
  onCancel: () => void;
  totalSentences: number;
  exportEngine: JobEngine;
  onExportEngineChange: (engine: JobEngine) => void;
  serverAvailable: boolean;
  fastTtsAvailable: boolean;
  mlxGpuAvailable: boolean;
}> = ({
  exporting,
  exportProgress,
  onGenerate,
  onCancel,
  totalSentences,
  exportEngine,
  onExportEngineChange,
  serverAvailable,
  fastTtsAvailable,
  mlxGpuAvailable,
}) => {
  if (exporting) {
    const pct = Math.round((exportProgress?.fraction ?? 0) * 100);
    const done = exportProgress?.done ?? 0;
    const total = exportProgress?.total ?? totalSentences;
    const audioSec = Math.round(exportProgress?.audioSeconds ?? 0);
    const mins = Math.floor(audioSec / 60);
    const secs = audioSec % 60;
    const etaLabel =
      exportProgress?.etaSeconds != null && exportProgress.etaSeconds > 0
        ? formatEta(exportProgress.etaSeconds)
        : '';
    return (
      <div className="rounded-2xl p-5 bg-surface-container-lowest shadow-ambient">
        <div className="flex items-center gap-2">
          <Icon name="graphic_eq" className="text-[18px] text-secondary" />
          <span className="font-label text-xs font-semibold tracking-wide uppercase">
            Rendering audio… ({pct}%)
          </span>
          {etaLabel && (
            <span className="ml-auto text-[11px] font-label font-medium text-secondary">
              {etaLabel}
            </span>
          )}
        </div>
        <div className="mt-3 text-[11px] font-label text-on-surface-variant flex justify-between">
          <span>
            {done} / {total} chunks
          </span>
          <span>
            {mins}:{secs.toString().padStart(2, '0')} audio
          </span>
        </div>
        <div className="mt-2 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
          <div
            className="h-full bg-secondary rounded-full transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
        {exportProgress?.currentText && (
          <p className="mt-3 text-[11px] text-on-surface-variant italic line-clamp-2">
            &ldquo;{exportProgress.currentText}&rdquo;
          </p>
        )}
        <button
          onClick={onCancel}
          className="mt-4 w-full py-2 rounded-full bg-surface-container-low text-on-surface font-label text-xs font-semibold hover:bg-surface-container-high transition-colors"
        >
          Cancel
        </button>
      </div>
    );
  }

  const isFast = fastTtsAvailable && exportEngine === 'fast';
  const kokoroLabel = mlxGpuAvailable ? 'Kokoro (GPU + CPU)' : 'Kokoro (Neural)';
  const description = isFast
    ? 'macOS native speech across all CPU cores with parallel ffmpeg MP3 encoding (~2–3 min for a 10-hour book, system voice).'
    : mlxGpuAvailable
      ? 'Real Kokoro-82M neural voice accelerated on both your Apple Silicon GPU (MLX) and all CPU cores, streamed straight from disk as MP3/WAV.'
      : serverAvailable
        ? 'Real Kokoro-82M neural voice synthesized on your local server and streamed straight from disk as MP3/WAV.'
        : 'Synthesizes the entire document in-browser with Kokoro-82M and downloads an audio file for offline listening.';

  return (
    <div className="rounded-2xl p-5 bg-primary-container/70 border border-primary/20">
      <div className="flex items-center gap-2">
        <Icon name="download" className="text-[18px] text-primary" />
        <span className="font-label text-xs font-semibold tracking-wide uppercase">
          Take it offline
        </span>
      </div>
      {fastTtsAvailable && (
        <div className="mt-3 flex bg-surface-container-lowest rounded-full p-1">
          {(
            [
              { id: 'kokoro' as const, label: kokoroLabel },
              { id: 'fast' as const, label: 'macOS Fast' },
            ]
          ).map((opt) => (
            <button
              key={opt.id}
              onClick={() => onExportEngineChange(opt.id)}
              className={`flex-1 py-1.5 rounded-full font-label text-[11px] transition-colors ${
                (opt.id === 'fast' ? isFast : !isFast)
                  ? 'bg-primary text-on-primary font-semibold'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
      <p className="text-xs text-on-surface-variant mt-2.5 leading-relaxed">{description}</p>
      <button
        onClick={onGenerate}
        className="mt-4 w-full py-2.5 rounded-full bg-primary text-on-primary font-label text-sm font-semibold flex items-center justify-center gap-2 hover:scale-[.98] transition-transform"
      >
        <Icon name="queue_music" className="text-[18px]" />
        Convert &amp; Download Audio
      </button>
    </div>
  );
};
