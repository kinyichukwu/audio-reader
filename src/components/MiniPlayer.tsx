import React from 'react';
import type { Document } from '../types';
import { Icon } from './Icon';

export const MiniPlayer: React.FC<{
  doc: Document;
  currentIndex: number;
  progress: number;
  minutesLeft: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  onOpenReader: () => void;
}> = ({
  doc,
  currentIndex,
  progress,
  minutesLeft,
  isPlaying,
  onTogglePlay,
  onStep,
  onOpenReader,
}) => (
  <div
    className="fixed left-1/2 -translate-x-1/2 w-[min(680px,calc(100%-1.5rem))] glass-dock rounded-2xl p-3 flex items-center gap-3 z-50"
    style={{ bottom: 'calc(var(--bottom-nav-h) + var(--safe-bottom) + 1.5rem)' }}
  >
    <button
      onClick={onOpenReader}
      className="w-11 h-12 rounded-lg overflow-hidden bg-surface-container-high flex items-center justify-center shrink-0"
    >
      {doc.thumbnail ? (
        <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
      ) : (
        <Icon name="picture_as_pdf" className="text-on-surface-variant" />
      )}
    </button>
    <div className="flex-1 min-w-0">
      <button onClick={onOpenReader} className="block text-left w-full">
        <div className="text-sm font-medium truncate">{doc.name}</div>
        <div className="text-[11px] text-on-surface-variant font-label">
          Sentence {currentIndex + 1} / {doc.totalSentences} • {minutesLeft} min left
        </div>
      </button>
      <div className="mt-1 h-1 bg-surface-container-highest rounded-full overflow-hidden">
        <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
      </div>
    </div>
    <div className="flex items-center gap-1">
      <button
        onClick={() => onStep(-1)}
        aria-label="Previous sentence"
        className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
      >
        <Icon name="skip_previous" className="text-[22px]" />
      </button>
      <button
        onClick={onTogglePlay}
        aria-label={isPlaying ? 'Pause' : 'Play'}
        className="w-11 h-11 rounded-full bg-secondary text-on-secondary flex items-center justify-center hover:scale-95 transition-transform"
      >
        <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[24px]" />
      </button>
      <button
        onClick={() => onStep(1)}
        aria-label="Next sentence"
        className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
      >
        <Icon name="skip_next" className="text-[22px]" />
      </button>
    </div>
  </div>
);
