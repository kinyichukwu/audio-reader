import React from 'react';
import type { ExportProgress } from '../export';
import type { JobEngine } from '../jobs';
import { SPEED_PRESETS, VOICES, type Document, type VoiceOption } from '../types';
import { ExportAudioCard } from '../components/ExportAudioCard';
import { Icon } from '../components/Icon';
import { JobsPanel } from '../components/JobsPanel';
import { MobileAudioDock } from '../components/MobileAudioDock';

export const ReaderView: React.FC<{
  activeDoc: Document | null;
  textChunks: string[];
  currentIndex: number;
  onSentenceClick: (idx: number) => void;
  textContainerRef: React.RefObject<HTMLDivElement>;
  highlightColor: string;
  isPlaying: boolean;
  loading: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  progress: number;
  minutesLeft: number;
  totalMinutes: number;
  voice: VoiceOption;
  speed: number;
  onSpeedChange: (s: number) => void;
  onVoiceChange: (v: string) => void;
  onSliderChange: (idx: number) => void;
  onUpload: () => void;
  onGenerateAudio: () => void;
  exporting: boolean;
  exportProgress: ExportProgress | null;
  onCancelExport: () => void;
  exportEngine: JobEngine;
  onExportEngineChange: (engine: JobEngine) => void;
  serverAvailable: boolean;
  fastTtsAvailable: boolean;
  mlxGpuAvailable: boolean;
  onOpenSummary: () => void;
}> = ({
  activeDoc,
  textChunks,
  currentIndex,
  onSentenceClick,
  textContainerRef,
  highlightColor,
  isPlaying,
  loading,
  onTogglePlay,
  onStep,
  progress,
  minutesLeft,
  totalMinutes,
  voice,
  speed,
  onSpeedChange,
  onVoiceChange,
  onSliderChange,
  onUpload,
  onGenerateAudio,
  exporting,
  exportProgress,
  onCancelExport,
  exportEngine,
  onExportEngineChange,
  serverAvailable,
  fastTtsAvailable,
  mlxGpuAvailable,
  onOpenSummary,
}) => {
  if (!activeDoc) {
    return (
      <div className="p-8 flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <div className="w-16 h-16 rounded-2xl bg-surface-container-low flex items-center justify-center">
          <Icon name="auto_stories" className="text-[28px] text-on-surface-variant" />
        </div>
        <h2 className="font-headline text-2xl font-bold">Nothing open yet</h2>
        <p className="text-on-surface-variant max-w-sm font-label text-sm">
          Upload a PDF to start synthesizing it into audio.
        </p>
        <button
          onClick={onUpload}
          className="mt-2 px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold"
        >
          Upload PDF
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="p-4 md:p-8 lg:p-10 grid grid-cols-12 gap-4 md:gap-6 pb-[320px] lg:pb-0">
        <article className="col-span-12 lg:col-span-8 bg-surface-container-lowest rounded-2xl p-5 md:p-8 lg:p-12 shadow-ambient">
          <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
            Section {Math.floor(currentIndex / 12) + 1} · Sentence {currentIndex + 1} of{' '}
            {activeDoc.totalSentences}
          </div>
          <h1 className="font-headline text-xl md:text-3xl font-bold mt-2">
            {activeDoc.name.replace(/\.pdf$/i, '')}
          </h1>

          <div className="mt-6 lg:hidden">
            <ExportAudioCard
              exporting={exporting}
              exportProgress={exportProgress}
              onGenerate={onGenerateAudio}
              onCancel={onCancelExport}
              totalSentences={activeDoc.totalSentences}
              exportEngine={exportEngine}
              onExportEngineChange={onExportEngineChange}
              serverAvailable={serverAvailable}
              fastTtsAvailable={fastTtsAvailable}
              mlxGpuAvailable={mlxGpuAvailable}
            />
          </div>

          <div
            ref={textContainerRef}
            className="mt-6 md:mt-8 md:max-h-[calc(100dvh-260px)] md:overflow-y-auto md:overscroll-contain md:pr-2 leading-[1.85] md:leading-[1.9] text-[16px] md:text-[17px] text-on-surface font-body"
          >
            {textChunks.map((chunk, idx) => {
              const isActive = idx === currentIndex;
              return (
                <span
                  key={idx}
                  onClick={() => onSentenceClick(idx)}
                  className={`cursor-pointer transition-colors ${
                    isActive
                      ? 'active-text font-medium'
                      : 'hover:bg-surface-container-low rounded px-0.5'
                  }`}
                  style={isActive ? { backgroundColor: highlightColor } : undefined}
                >
                  {chunk}{' '}
                </span>
              );
            })}
          </div>
        </article>

        <aside className="hidden lg:flex lg:flex-col col-span-12 lg:col-span-4 gap-4">
          <div className="glass-dock rounded-2xl p-5">
            <div className="flex items-center justify-between">
              <span className="font-headline font-semibold">Audio Curator</span>
              {loading && (
                <span className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                  Loading…
                </span>
              )}
            </div>

            <div className="mt-4">
              <div className="flex items-center justify-between text-[11px] font-label text-on-surface-variant">
                <span>
                  {currentIndex + 1} / {activeDoc.totalSentences}
                </span>
                <span>
                  {minutesLeft} min / {totalMinutes} min remaining
                </span>
              </div>
              <input
                type="range"
                className="scrubber w-full mt-3"
                min={0}
                max={Math.max(1, activeDoc.totalSentences - 1)}
                value={currentIndex}
                onChange={(e) => onSliderChange(parseInt(e.target.value, 10))}
              />
              <div className="mt-1 h-1 bg-surface-container-highest rounded-full overflow-hidden">
                <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
              </div>
            </div>

            <div className="mt-5">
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

            <div className="mt-4">
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Speed
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {SPEED_PRESETS.map((s) => (
                  <button
                    key={s}
                    onClick={() => onSpeedChange(s)}
                    className={`flex-1 py-1.5 rounded-full font-label text-xs transition-colors ${
                      speed === s
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-center gap-6 mt-6">
              <button
                onClick={() => onStep(-1)}
                aria-label="Previous sentence"
                className="w-11 h-11 rounded-full bg-surface-container-lowest text-on-surface flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name="skip_previous" className="text-[22px]" />
              </button>
              <button
                onClick={onTogglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                className="w-14 h-14 rounded-full bg-secondary text-on-secondary flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[28px]" />
              </button>
              <button
                onClick={() => onStep(1)}
                aria-label="Next sentence"
                className="w-11 h-11 rounded-full bg-surface-container-lowest text-on-surface flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name="skip_next" className="text-[22px]" />
              </button>
            </div>
          </div>

          <ExportAudioCard
            exporting={exporting}
            exportProgress={exportProgress}
            onGenerate={onGenerateAudio}
            onCancel={onCancelExport}
            totalSentences={activeDoc.totalSentences}
            exportEngine={exportEngine}
            onExportEngineChange={onExportEngineChange}
            serverAvailable={serverAvailable}
            fastTtsAvailable={fastTtsAvailable}
            mlxGpuAvailable={mlxGpuAvailable}
          />

          <JobsPanel compact />

          <button
            onClick={onOpenSummary}
            className="text-left bg-surface-container-low hover:bg-surface-container rounded-2xl p-5 transition-colors"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Icon name="auto_awesome" className="text-[18px] text-secondary" />
                <span className="font-label text-xs font-semibold">Key Passages</span>
              </div>
              <Icon name="chevron_right" className="text-[18px] text-on-surface-variant" />
            </div>
            <p className="text-xs text-on-surface-variant mt-2 leading-relaxed">
              Extract the highest-signal sentences from this document offline with local TF-IDF
              ranking.
            </p>
          </button>
        </aside>
      </div>

      <MobileAudioDock
        activeDoc={activeDoc}
        currentIndex={currentIndex}
        progress={progress}
        minutesLeft={minutesLeft}
        totalMinutes={totalMinutes}
        isPlaying={isPlaying}
        loading={loading}
        onTogglePlay={onTogglePlay}
        onStep={onStep}
        onSliderChange={onSliderChange}
        voice={voice}
        onVoiceChange={onVoiceChange}
        speed={speed}
        onSpeedChange={onSpeedChange}
      />
    </>
  );
};
