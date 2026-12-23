import React, { useEffect, useMemo } from 'react';
import {
  computeReaderPages,
  DEFAULT_PAGE_SENTENCE_LIMIT,
  findActiveChapter,
} from '../readerUtils';
import type { ChapterInfo } from '../types';
import { Icon } from './Icon';

function estimateChapterMinutes(sentenceCount: number): number {
  return Math.max(1, Math.round((Math.max(0, sentenceCount) * 6) / 60));
}

export const ChaptersDrawer: React.FC<{
  open: boolean;
  onClose: () => void;
  chapters: ChapterInfo[];
  totalSentences: number;
  currentIndex: number;
  onSelectChapter: (startIndex: number) => void;
  onExportChapter: (chapter: ChapterInfo) => void;
}> = ({
  open,
  onClose,
  chapters,
  totalSentences,
  currentIndex,
  onSelectChapter,
  onExportChapter,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  const activeChapter = useMemo(
    () => findActiveChapter(chapters, currentIndex),
    [chapters, currentIndex],
  );

  const fallbackSections = useMemo(() => {
    if (chapters.length > 0) return [];
    return computeReaderPages(totalSentences, undefined, DEFAULT_PAGE_SENTENCE_LIMIT);
  }, [chapters.length, totalSentences]);

  if (!open) return null;

  return (
    <>
      <div
        className="fixed inset-0 bg-black/35 z-40 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        className="fixed right-0 top-0 h-full w-full max-w-[440px] bg-surface text-on-surface z-50 flex flex-col shadow-2xl border-l border-outline-variant/20"
        role="dialog"
        aria-modal="true"
        aria-label="Chapters"
        style={{ animation: 'aaSlideInRight 200ms ease-out' }}
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-5 py-4 border-b border-outline-variant/20 safe-top">
          <div className="w-9 h-9 rounded-xl bg-secondary-container text-on-secondary-container flex items-center justify-center shrink-0">
            <Icon name="toc" className="text-[20px]" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="font-headline font-bold text-base">Chapters</h2>
            <p className="text-[11px] font-label text-on-surface-variant">
              {chapters.length > 0
                ? `${chapters.length} ${chapters.length === 1 ? 'chapter' : 'chapters'} · ${totalSentences.toLocaleString()} sentences`
                : `${totalSentences.toLocaleString()} sentences`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close chapters drawer"
            className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2 safe-bottom">
          {chapters.length > 0 ? (
            chapters.map((ch) => {
              const isActive = activeChapter?.id === ch.id;
              const sentenceCount = Math.max(0, ch.endIndex - ch.startIndex);
              const estMin = estimateChapterMinutes(sentenceCount);
              const level = Math.min(3, Math.max(0, ch.level ?? 0));

              return (
                <div
                  key={ch.id}
                  style={{ marginLeft: `${level * 12}px` }}
                  className={`rounded-2xl p-3.5 transition-colors border ${
                    isActive
                      ? 'bg-secondary-container/50 border-secondary/40'
                      : 'bg-surface-container-low border-transparent hover:bg-surface-container'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        onSelectChapter(ch.startIndex);
                        onClose();
                      }}
                      className="text-left flex-1 min-w-0"
                    >
                      <div className="flex items-center gap-2">
                        {isActive && (
                          <span
                            className="w-2 h-2 rounded-full bg-secondary shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span
                          className={`font-label text-sm truncate ${
                            isActive ? 'font-bold text-on-surface' : 'font-semibold text-on-surface'
                          }`}
                        >
                          {ch.title}
                        </span>
                      </div>

                      <div className="mt-1 flex items-center gap-2.5 flex-wrap text-[11px] font-label text-on-surface-variant">
                        {typeof ch.pageNumber === 'number' && ch.pageNumber > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-surface-container-highest text-[10px]">
                            p. {ch.pageNumber}
                          </span>
                        )}
                        <span>{sentenceCount.toLocaleString()} sentences</span>
                        <span>~{estMin} min</span>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          onSelectChapter(ch.startIndex);
                          onClose();
                        }}
                        title="Jump to chapter"
                        aria-label={`Jump to ${ch.title}`}
                        className="w-8 h-8 rounded-full bg-surface-container-lowest hover:bg-secondary hover:text-on-secondary text-on-surface flex items-center justify-center transition-colors shadow-sm"
                      >
                        <Icon name="arrow_forward" className="text-[16px]" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onExportChapter(ch);
                        }}
                        title={`Export "${ch.title}" audio`}
                        aria-label={`Export audio for ${ch.title}`}
                        className="w-8 h-8 rounded-full bg-surface-container-lowest hover:bg-primary hover:text-on-primary text-on-surface flex items-center justify-center transition-colors shadow-sm"
                      >
                        <Icon name="download" className="text-[16px]" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          ) : (
            <div className="space-y-4">
              <div className="rounded-2xl bg-surface-container-low p-5 text-center">
                <div className="w-11 h-11 rounded-2xl bg-surface-container mx-auto flex items-center justify-center text-on-surface-variant">
                  <Icon name="menu_book" className="text-[22px]" />
                </div>
                <p className="mt-3 font-label text-sm font-semibold text-on-surface">
                  No table of contents found in this document
                </p>
                <p className="mt-1 text-xs font-label text-on-surface-variant">
                  Jump directly to any ~{DEFAULT_PAGE_SENTENCE_LIMIT}-sentence section below.
                </p>
              </div>

              {fallbackSections.length > 0 && (
                <div className="space-y-2">
                  <div className="px-1 text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                    Quick Section Jumps
                  </div>
                  {fallbackSections.map((sec) => {
                    const isActive =
                      currentIndex >= sec.startIndex && currentIndex < sec.endIndex;
                    const count = sec.endIndex - sec.startIndex;
                    return (
                      <button
                        key={sec.pageIndex}
                        type="button"
                        onClick={() => {
                          onSelectChapter(sec.startIndex);
                          onClose();
                        }}
                        className={`w-full text-left rounded-2xl p-3.5 flex items-center justify-between gap-3 transition-colors border ${
                          isActive
                            ? 'bg-secondary-container/50 border-secondary/40'
                            : 'bg-surface-container-low border-transparent hover:bg-surface-container'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-label text-sm font-semibold text-on-surface">
                            Section {sec.pageIndex + 1}
                          </div>
                          <div className="mt-0.5 text-[11px] font-label text-on-surface-variant">
                            Sentences {sec.startIndex + 1}–{sec.endIndex} · ~
                            {estimateChapterMinutes(count)} min
                          </div>
                        </div>
                        <Icon
                          name={isActive ? 'play_circle' : 'arrow_forward'}
                          className={`text-[18px] ${
                            isActive ? 'text-secondary' : 'text-on-surface-variant'
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </aside>

      <style>{`
        @keyframes aaSlideInRight {
          from { transform: translateX(100%); }
          to   { transform: translateX(0); }
        }
      `}</style>
    </>
  );
};
