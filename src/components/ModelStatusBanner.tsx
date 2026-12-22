import React from 'react';
import type { ModelStatus, ProgressEvent as TtsProgressEvent } from '../tts';

export const ModelStatusBanner: React.FC<{
  status: ModelStatus;
  progress: TtsProgressEvent | null;
  error: string | null;
  onRetry: () => void;
}> = ({ status, progress, error, onRetry }) => {
  if (status === 'ready' || status === 'idle') return null;

  const pct = progress ? Math.round(progress.fraction * 100) : 0;
  const isLoading = status === 'initializing';

  return (
    <div
      className={`mx-4 mt-2 mb-1 md:mx-8 rounded-2xl px-4 py-3 flex items-center gap-3 text-sm font-label transition-all ${
        isLoading
          ? 'bg-secondary-container text-on-secondary-container'
          : 'bg-error-container text-on-error-container'
      }`}
      role="status"
      aria-live="polite"
    >
      {isLoading ? (
        <>
          <span
            className="material-symbols-outlined text-[18px] animate-spin"
            style={{ animationDuration: '1.4s' }}
          >
            progress_activity
          </span>
          <div className="flex-1 min-w-0">
            <div className="font-medium leading-snug">
              {pct === 0 ? 'Loading voice model…' : `Downloading voice — ${pct}%`}
            </div>
            {progress && progress.file && (
              <div className="text-xs opacity-70 truncate mt-0.5">{progress.file}</div>
            )}
            {pct > 0 && (
              <div className="mt-1.5 h-1 rounded-full bg-black/10 overflow-hidden">
                <div
                  className="h-full rounded-full bg-secondary transition-all duration-300"
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
          </div>
          <div className="text-xs font-semibold shrink-0 opacity-70">
            {pct > 0 ? `${pct}%` : '…'}
          </div>
        </>
      ) : (
        <>
          <span className="material-symbols-outlined text-[18px]">error_outline</span>
          <div className="flex-1 min-w-0">
            <div className="font-medium">Voice model failed to load</div>
            {error && <div className="text-xs opacity-70 truncate mt-0.5">{error}</div>}
          </div>
          <button
            onClick={onRetry}
            className="shrink-0 px-3 py-1.5 rounded-full bg-secondary text-on-secondary text-xs font-semibold hover:opacity-90 active:scale-95 transition"
          >
            Retry
          </button>
        </>
      )}
    </div>
  );
};
