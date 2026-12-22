import React, { useState } from 'react';
import { SPEED_PRESETS, VOICES, type Document, type VoiceOption } from '../types';
import { Icon } from './Icon';

export const MobileAudioDock: React.FC<{
  activeDoc: Document;
  currentIndex: number;
  progress: number;
  minutesLeft: number;
  totalMinutes: number;
  isPlaying: boolean;
  loading: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  onSliderChange: (idx: number) => void;
  voice: VoiceOption;
  onVoiceChange: (v: string) => void;
  speed: number;
  onSpeedChange: (s: number) => void;
}> = ({
  activeDoc,
  currentIndex,
  progress,
  minutesLeft,
  totalMinutes,
  isPlaying,
  loading,
  onTogglePlay,
  onStep,
  onSliderChange,
  voice,
  onVoiceChange,
  speed,
  onSpeedChange,
}) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      className="lg:hidden fixed left-0 right-0 z-30 px-3"
      style={{ bottom: 'calc(var(--bottom-nav-h) + var(--safe-bottom) + 8px)' }}
    >
      <div className="glass-dock rounded-2xl overflow-hidden">
        <div className="p-3 flex items-center gap-3">
          <button
            onClick={() => setExpanded((e) => !e)}
            className="flex-1 min-w-0 text-left"
            aria-label={expanded ? 'Collapse player' : 'Expand player'}
          >
            <div className="flex items-center gap-2 text-[11px] font-label text-on-surface-variant">
              <span className="truncate">
                {voice.name} — {voice.description}
              </span>
              {loading && <span className="text-tertiary-container shrink-0">• loading</span>}
            </div>
            <div className="mt-1.5 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
              <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
            </div>
            <div className="mt-1 flex justify-between text-[10px] font-label text-on-surface-variant">
              <span>
                {currentIndex + 1} / {activeDoc.totalSentences}
              </span>
              <span>{minutesLeft} min left</span>
            </div>
          </button>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => onStep(-1)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label="Previous"
            >
              <Icon name="skip_previous" className="text-[22px]" />
            </button>
            <button
              onClick={onTogglePlay}
              className="w-12 h-12 rounded-full bg-secondary text-on-secondary flex items-center justify-center shadow-ambient active:scale-95 transition-transform"
              aria-label={isPlaying ? 'Pause' : 'Play'}
            >
              <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[26px]" />
            </button>
            <button
              onClick={() => onStep(1)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label="Next"
            >
              <Icon name="skip_next" className="text-[22px]" />
            </button>
            <button
              onClick={() => setExpanded((e) => !e)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label={expanded ? 'Collapse' : 'Expand'}
            >
              <Icon name={expanded ? 'expand_more' : 'expand_less'} className="text-[22px]" />
            </button>
          </div>
        </div>

        {expanded && (
          <div className="bg-surface-container-low/60 px-4 pb-4 pt-3 space-y-4">
            <div>
              <div className="flex items-center justify-between text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                <span>Scrub</span>
                <span>
                  {minutesLeft} / {totalMinutes} min
                </span>
              </div>
              <input
                type="range"
                className="scrubber w-full"
                min={0}
                max={Math.max(1, activeDoc.totalSentences - 1)}
                value={currentIndex}
                onChange={(e) => onSliderChange(parseInt(e.target.value, 10))}
              />
            </div>

            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Voice Persona
              </div>
              <select
                value={voice.id}
                onChange={(e) => onVoiceChange(e.target.value)}
                className="w-full bg-surface-container-lowest rounded-xl px-3 py-2.5 font-label text-sm outline-none"
              >
                {VOICES.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} — {v.description}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Speed
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {SPEED_PRESETS.map((s) => (
                  <button
                    key={s}
                    onClick={() => onSpeedChange(s)}
                    className={`flex-1 py-3 rounded-full font-label text-xs transition-colors ${
                      speed === s
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
