import type { FormatOptions } from '../components/AudioFormatPicker';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AnnotationRecord } from '../annotations';
import type { ExportProgress } from '../export';
import type { JobEngine, JobRecord } from '../jobs';
import {
  computeReaderPages,
  findActiveChapter,
  findMatchingSentences,
  findPageForSentence,
  groupPageParagraphs,
} from '../readerUtils';
import {
  SPEED_PRESETS,
  VOICES,
  type ChapterInfo,
  type Document,
  type ThemeMode,
  type VoiceOption,
} from '../types';
import { AnnotationsDrawer } from '../components/AnnotationsDrawer';
import { ChaptersDrawer } from '../components/ChaptersDrawer';
import { ExportAudioCard } from '../components/ExportAudioCard';
import { Icon } from '../components/Icon';
import { JobsPanel } from '../components/JobsPanel';
import { MobileAudioDock } from '../components/MobileAudioDock';

const INLINE_HIGHLIGHT_SWATCHES = [
  { label: 'Amber', color: 'rgba(248, 160, 16, 0.28)' },
  { label: 'Mint', color: 'rgba(86, 178, 128, 0.26)' },
  { label: 'Rose', color: 'rgba(218, 118, 178, 0.26)' },
] as const;

const THEME_META: Record<ThemeMode, { label: string; icon: string; next: ThemeMode }> = {
  light: { label: 'Light', icon: 'light_mode', next: 'sepia' },
  sepia: { label: 'Sepia', icon: 'auto_stories', next: 'dark' },
  dark: { label: 'Dark', icon: 'dark_mode', next: 'light' },
};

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
  formatOptions: FormatOptions;
  exportEngine: JobEngine;
  onExportEngineChange: (engine: JobEngine) => void;
  serverAvailable: boolean;
  fastTtsAvailable: boolean;
  mlxGpuAvailable: boolean;
  onOpenSummary: () => void;
  autoScroll?: boolean;
  theme?: ThemeMode;
  onThemeChange?: (theme: ThemeMode) => void;
  onExportChapter?: (chapter: ChapterInfo) => void;
  annotations?: AnnotationRecord[];
  onToggleBookmark?: (sentenceIndex: number) => void;
  onSaveHighlight?: (sentenceIndex: number, color: string) => void;
  onSaveNote?: (sentenceIndex: number, note: string) => void;
  onDeleteAnnotation?: (id: string) => void;
  searchInputRef?: React.RefObject<HTMLInputElement>;
  showSearch?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  chaptersOpen?: boolean;
  onChaptersOpenChange?: (open: boolean) => void;
  annotationsOpen?: boolean;
  onAnnotationsOpenChange?: (open: boolean) => void;
  onPlayJob?: (job: JobRecord) => void;
  lanUrl?: string | null;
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
  formatOptions,
  exportEngine,
  onExportEngineChange,
  serverAvailable,
  fastTtsAvailable,
  mlxGpuAvailable,
  onOpenSummary,
  autoScroll = true,
  theme = 'light',
  onThemeChange,
  onExportChapter,
  annotations = [],
  onToggleBookmark,
  onSaveHighlight,
  onSaveNote,
  onDeleteAnnotation,
  searchInputRef,
  showSearch,
  onSearchOpenChange,
  chaptersOpen,
  onChaptersOpenChange,
  annotationsOpen,
  onAnnotationsOpenChange,
  onPlayJob,
  lanUrl,
}) => {
  const [internalSearchOpen, setInternalSearchOpen] = useState(false);
  const [internalChaptersOpen, setInternalChaptersOpen] = useState(false);
  const [internalAnnotationsOpen, setInternalAnnotationsOpen] = useState(false);

  const isSearchOpen = showSearch !== undefined ? showSearch : internalSearchOpen;
  const isChaptersOpen = chaptersOpen !== undefined ? chaptersOpen : internalChaptersOpen;
  const isAnnotationsOpen =
    annotationsOpen !== undefined ? annotationsOpen : internalAnnotationsOpen;

  const setSearchOpen = (open: boolean) => {
    if (showSearch === undefined) setInternalSearchOpen(open);
    onSearchOpenChange?.(open);
  };
  const setChaptersOpen = (open: boolean) => {
    if (chaptersOpen === undefined) setInternalChaptersOpen(open);
    onChaptersOpenChange?.(open);
  };
  const setAnnotationsOpen = (open: boolean) => {
    if (annotationsOpen === undefined) setInternalAnnotationsOpen(open);
    onAnnotationsOpenChange?.(open);
  };

  const fallbackSearchRef = useRef<HTMLInputElement>(null);
  const resolvedSearchRef = searchInputRef ?? fallbackSearchRef;

  const [inBookQuery, setInBookQuery] = useState('');
  const [activeMatchPos, setActiveMatchPos] = useState(0);

  const [noteEditorOpen, setNoteEditorOpen] = useState(false);
  const [showMobileExport, setShowMobileExport] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');

  const chapters = useMemo(() => activeDoc?.chapters ?? [], [activeDoc?.chapters]);
  const pages = useMemo(
    () => computeReaderPages(textChunks.length, chapters),
    [textChunks.length, chapters],
  );

  const [currentPage, setCurrentPage] = useState(() =>
    findPageForSentence(pages, currentIndex),
  );
  const prevDocIdRef = useRef<string | null>(activeDoc?.id ?? null);
  const prevIndexRef = useRef<number>(currentIndex);

  // Auto-sync displayed page when activeDoc changes or currentIndex moves
  // (e.g. playback advances, chapter jump, scrubber seek, search jump).
  useEffect(() => {
    const docId = activeDoc?.id ?? null;
    const docChanged = prevDocIdRef.current !== docId;
    const indexChanged = prevIndexRef.current !== currentIndex;
    prevDocIdRef.current = docId;
    prevIndexRef.current = currentIndex;

    if (pages.length === 0) {
      if (currentPage !== 0) setCurrentPage(0);
      return;
    }

    if (docChanged) {
      setCurrentPage(findPageForSentence(pages, currentIndex));
      setInBookQuery('');
      setActiveMatchPos(0);
      setNoteEditorOpen(false);
      return;
    }

    if (indexChanged) {
      const targetPage = findPageForSentence(pages, currentIndex);
      if (targetPage !== currentPage) {
        setCurrentPage(targetPage);
      }
      setNoteEditorOpen(false);
    } else if (currentPage >= pages.length) {
      setCurrentPage(Math.max(0, pages.length - 1));
    }
  }, [activeDoc?.id, currentIndex, pages, currentPage]);

  // Auto-scroll active sentence after pagination updates settle.
  useEffect(() => {
    if (!autoScroll) return;
    const el = textContainerRef.current?.querySelector('.active-text');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [currentIndex, currentPage, autoScroll, textContainerRef]);

  // Focus in-book search input when opened.
  useEffect(() => {
    if (!isSearchOpen) return;
    const t = window.setTimeout(() => {
      resolvedSearchRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(t);
  }, [isSearchOpen, resolvedSearchRef]);

  const activePage = pages[Math.min(currentPage, Math.max(0, pages.length - 1))];
  const pageParagraphs = useMemo(() => {
    if (!activePage) return [];
    return groupPageParagraphs(
      activePage.startIndex,
      activePage.endIndex,
      activeDoc?.paragraphBreaks,
    );
  }, [activePage, activeDoc?.paragraphBreaks]);

  const activeChapter = useMemo(
    () => findActiveChapter(chapters, currentIndex),
    [chapters, currentIndex],
  );

  const searchMatches = useMemo(
    () => (isSearchOpen ? findMatchingSentences(textChunks, inBookQuery) : []),
    [isSearchOpen, textChunks, inBookQuery],
  );
  const searchMatchSet = useMemo(() => new Set(searchMatches), [searchMatches]);

  useEffect(() => {
    setActiveMatchPos(0);
  }, [inBookQuery]);

  const annotationIndexMap = useMemo(() => {
    const map = new Map<
      number,
      { highlightColor?: string; hasBookmark: boolean; hasNote: boolean }
    >();
    for (const ann of annotations) {
      const entry = map.get(ann.sentenceIndex) ?? {
        hasBookmark: false,
        hasNote: false,
      };
      if (ann.kind === 'highlight' && ann.color) {
        entry.highlightColor = ann.color;
      } else if (ann.kind === 'bookmark') {
        entry.hasBookmark = true;
      } else if (ann.kind === 'note') {
        entry.hasNote = true;
      }
      map.set(ann.sentenceIndex, entry);
    }
    return map;
  }, [annotations]);

  const currentSentenceAnnotations = useMemo(
    () => annotations.filter((a) => a.sentenceIndex === currentIndex),
    [annotations, currentIndex],
  );
  const currentIsBookmarked = currentSentenceAnnotations.some((a) => a.kind === 'bookmark');
  const currentHighlight = currentSentenceAnnotations.find((a) => a.kind === 'highlight');
  const currentNote = currentSentenceAnnotations.find((a) => a.kind === 'note');

  const jumpToSentenceAndPage = (sentenceIndex: number) => {
    setCurrentPage(findPageForSentence(pages, sentenceIndex));
    onSliderChange(sentenceIndex);
  };

  const jumpToSearchMatch = (delta: number) => {
    if (searchMatches.length === 0) return;
    const nextPos =
      (activeMatchPos + delta + searchMatches.length) % searchMatches.length;
    setActiveMatchPos(nextPos);
    jumpToSentenceAndPage(searchMatches[nextPos]);
  };

  if (!activeDoc) {
    return (
      <div className="p-8 flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <div className="w-16 h-16 rounded-2xl bg-surface-container-low flex items-center justify-center">
          <Icon name="auto_stories" className="text-[28px] text-on-surface-variant" />
        </div>
        <h2 className="font-headline text-2xl font-bold">Nothing open yet</h2>
        <p className="text-on-surface-variant max-w-sm font-label text-sm">
          Upload a PDF or EPUB to start synthesizing it into audio.
        </p>
        <button
          onClick={onUpload}
          className="mt-2 px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold"
        >
          Upload PDF / EPUB
        </button>
      </div>
    );
  }

  const cleanTitle = activeDoc.name.replace(/\.(pdf|epub)$/i, '');
  const isViewingPlayingPage =
    !activePage ||
    (currentIndex >= activePage.startIndex && currentIndex < activePage.endIndex);
  const themeInfo = THEME_META[theme] ?? THEME_META.light;

  const handleOpenNoteEditor = () => {
    setNoteDraft(currentNote?.note ?? '');
    setNoteEditorOpen((prev) => !prev);
  };

  const handleSaveInlineNote = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = noteDraft.trim();
    if (!trimmed) return;
    onSaveNote?.(currentIndex, trimmed);
    setNoteEditorOpen(false);
  };

  return (
    <>
      <div className="p-4 md:p-8 lg:p-10 grid grid-cols-12 gap-4 md:gap-6 pb-[320px] lg:pb-0">
        <article className="col-span-12 lg:col-span-8 bg-surface-container-lowest rounded-2xl p-5 md:p-8 lg:p-12 shadow-ambient">
          {/* Header status + action buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{activeChapter ? activeChapter.title : `Page ${currentPage + 1}`}</span>
              <span>·</span>
              <span>
                Sentence {currentIndex + 1} of {activeDoc.totalSentences}
              </span>
              {pages.length > 1 && (
                <>
                  <span>·</span>
                  <span>
                    Page {currentPage + 1} of {pages.length}
                  </span>
                </>
              )}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => setChaptersOpen(true)}
                className="px-3 py-1.5 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold flex items-center gap-1.5 transition-colors"
                title="Open chapters"
              >
                <Icon name="toc" className="text-[16px] text-secondary" />
                <span>Chapters</span>
                {chapters.length > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-secondary-container text-on-secondary-container text-[10px] font-bold">
                    {chapters.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setAnnotationsOpen(true)}
                className="px-3 py-1.5 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold flex items-center gap-1.5 transition-colors"
                title="Open notes & bookmarks"
              >
                <Icon name="bookmarks" className="text-[16px] text-secondary" />
                <span>Notes</span>
                {annotations.length > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-tertiary-container/70 text-on-tertiary-container text-[10px] font-bold">
                    {annotations.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setSearchOpen(!isSearchOpen)}
                aria-pressed={isSearchOpen}
                className={`px-3 py-1.5 rounded-full font-label text-xs font-semibold flex items-center gap-1.5 transition-colors ${
                  isSearchOpen
                    ? 'bg-secondary text-on-secondary'
                    : 'bg-surface-container-low hover:bg-surface-container text-on-surface'
                }`}
                title="Search inside book (/)"
              >
                <Icon name="search" className="text-[16px]" />
                <span className="hidden sm:inline">Search</span>
              </button>

              <button
                type="button"
                onClick={() => onThemeChange?.(themeInfo.next)}
                className="px-3 py-1.5 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold flex items-center gap-1.5 transition-colors"
                title={`Theme: ${themeInfo.label} (click to switch)`}
                aria-label={`Reading theme ${themeInfo.label}, switch theme`}
              >
                <Icon name={themeInfo.icon} className="text-[16px] text-secondary" />
                <span className="hidden sm:inline">{themeInfo.label}</span>
              </button>
            </div>
          </div>

          <h1 className="font-headline text-xl md:text-3xl font-bold mt-2">{cleanTitle}</h1>

          {/* Cross-book search bar */}
          {isSearchOpen && (
            <div className="mt-4 rounded-2xl bg-surface-container-low p-3 flex flex-wrap items-center gap-2 border border-outline-variant/25">
              <Icon name="search" className="text-[18px] text-on-surface-variant shrink-0" />
              <input
                ref={resolvedSearchRef}
                type="text"
                value={inBookQuery}
                onChange={(e) => setInBookQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (searchMatches.length > 0) {
                      if (e.shiftKey) {
                        jumpToSearchMatch(-1);
                      } else {
                        const target =
                          searchMatches[activeMatchPos] ?? searchMatches[0];
                        if (currentIndex === target) {
                          jumpToSearchMatch(1);
                        } else {
                          jumpToSentenceAndPage(target);
                        }
                      }
                    }
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setSearchOpen(false);
                  }
                }}
                placeholder="Find across entire book…"
                aria-label="Search inside document"
                className="flex-1 min-w-[140px] bg-transparent outline-none text-sm font-label text-on-surface placeholder:text-on-surface-variant"
              />
              {inBookQuery.trim() && (
                <span className="text-[11px] font-label text-on-surface-variant shrink-0">
                  {searchMatches.length > 0
                    ? `${activeMatchPos + 1} of ${searchMatches.length}`
                    : '0 matches'}
                </span>
              )}
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={searchMatches.length === 0}
                  onClick={() => jumpToSearchMatch(-1)}
                  aria-label="Previous match"
                  className="w-7 h-7 rounded-full bg-surface-container-lowest hover:bg-surface-container disabled:opacity-40 flex items-center justify-center"
                >
                  <Icon name="keyboard_arrow_up" className="text-[18px]" />
                </button>
                <button
                  type="button"
                  disabled={searchMatches.length === 0}
                  onClick={() => jumpToSearchMatch(1)}
                  aria-label="Next match"
                  className="w-7 h-7 rounded-full bg-surface-container-lowest hover:bg-surface-container disabled:opacity-40 flex items-center justify-center"
                >
                  <Icon name="keyboard_arrow_down" className="text-[18px]" />
                </button>
                <button
                  type="button"
                  onClick={() => setSearchOpen(false)}
                  aria-label="Close search"
                  className="w-7 h-7 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
                >
                  <Icon name="close" className="text-[16px]" />
                </button>
              </div>
            </div>
          )}

          {/* Off-page indicator + Jump to playing */}
          {!isViewingPlayingPage && (
            <div className="mt-4 rounded-xl bg-secondary-container/60 px-3.5 py-2 flex items-center justify-between gap-2 text-xs font-label">
              <span className="text-on-secondary-container">
                Active sentence ({currentIndex + 1}) is on Page{' '}
                {findPageForSentence(pages, currentIndex) + 1}.
              </span>
              <button
                type="button"
                onClick={() => setCurrentPage(findPageForSentence(pages, currentIndex))}
                className="px-3 py-1 rounded-full bg-secondary text-on-secondary font-semibold hover:opacity-90 transition-opacity shrink-0"
              >
                Jump to playing
              </button>
            </div>
          )}

          {/* Inline annotation bar for focused/active sentence */}
          <div className="mt-4 rounded-2xl bg-surface-container-low/80 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[11px] font-label text-on-surface-variant">
              <Icon name="edit_note" className="text-[16px] text-secondary" />
              <span>Sentence {currentIndex + 1}</span>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => onToggleBookmark?.(currentIndex)}
                aria-pressed={currentIsBookmarked}
                className={`px-2.5 py-1 rounded-full font-label text-[11px] font-semibold flex items-center gap-1 transition-colors ${
                  currentIsBookmarked
                    ? 'bg-secondary text-on-secondary'
                    : 'bg-surface-container-lowest hover:bg-surface-container text-on-surface'
                }`}
              >
                <Icon
                  name={currentIsBookmarked ? 'bookmark' : 'bookmark_border'}
                  className="text-[14px]"
                />
                <span>{currentIsBookmarked ? 'Bookmarked' : 'Bookmark'}</span>
              </button>

              <div className="flex items-center gap-1 bg-surface-container-lowest rounded-full px-2 py-1">
                <span className="text-[10px] font-label text-on-surface-variant mr-0.5">
                  Highlight
                </span>
                {INLINE_HIGHLIGHT_SWATCHES.map((sw) => {
                  const selected = currentHighlight?.color === sw.color;
                  return (
                    <button
                      key={sw.label}
                      type="button"
                      onClick={() => onSaveHighlight?.(currentIndex, sw.color)}
                      title={`Highlight ${sw.label}`}
                      aria-label={`Highlight sentence ${currentIndex + 1} ${sw.label}`}
                      className={`w-4 h-4 rounded-full transition-transform ${
                        selected
                          ? 'scale-110 ring-2 ring-secondary ring-offset-1 ring-offset-surface-container-lowest'
                          : 'hover:scale-110'
                      }`}
                      style={{ backgroundColor: sw.color }}
                    />
                  );
                })}
              </div>

              <button
                type="button"
                onClick={handleOpenNoteEditor}
                className={`px-2.5 py-1 rounded-full font-label text-[11px] font-semibold flex items-center gap-1 transition-colors ${
                  currentNote || noteEditorOpen
                    ? 'bg-tertiary-container/70 text-on-tertiary-container'
                    : 'bg-surface-container-lowest hover:bg-surface-container text-on-surface'
                }`}
              >
                <Icon name="sticky_note_2" className="text-[14px]" />
                <span>{currentNote ? 'Edit Note' : 'Add Note'}</span>
              </button>
            </div>
          </div>

          {noteEditorOpen && (
            <form
              onSubmit={handleSaveInlineNote}
              className="mt-2 rounded-2xl bg-surface-container-low p-3 space-y-2 border border-outline-variant/25"
            >
              <textarea
                rows={2}
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder={`Write a note for sentence ${currentIndex + 1}…`}
                autoFocus
                className="w-full rounded-xl bg-surface-container-lowest border border-outline-variant/30 focus:border-secondary px-3 py-2 text-xs font-body text-on-surface outline-none resize-y"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setNoteEditorOpen(false)}
                  className="px-3 py-1 rounded-full bg-surface-container text-on-surface font-label text-[11px] font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!noteDraft.trim()}
                  className="px-3 py-1 rounded-full bg-secondary text-on-secondary font-label text-[11px] font-semibold disabled:opacity-50"
                >
                  Save Note
                </button>
              </div>
            </form>
          )}

          <div className="mt-4 lg:hidden">
            <button type="button" aria-expanded={showMobileExport || exporting}
              className="flex w-full items-center gap-2 rounded-xl bg-primary-container/70 px-4 py-3 text-on-primary-container text-sm font-label font-semibold"
              onClick={() => setShowMobileExport(open => !open)} disabled={exporting}>
              <Icon name="download" className="text-[18px]" />
              Export audiobook
              <span className="ml-auto text-xs">{formatOptions.selected.toUpperCase()}</span>
              <Icon name={showMobileExport || exporting ? 'expand_less' : 'expand_more'} className="text-[18px]" />
            </button>
            {(showMobileExport || exporting) && (
              <div className="mt-2">
                <ExportAudioCard
                  exporting={exporting}
                  exportProgress={exportProgress}
                  onGenerate={onGenerateAudio}
                  onCancel={onCancelExport}
                  totalSentences={activeDoc.totalSentences}
                  formatOptions={formatOptions}
                  exportEngine={exportEngine}
                  onExportEngineChange={onExportEngineChange}
                  serverAvailable={serverAvailable}
                  fastTtsAvailable={fastTtsAvailable}
                  mlxGpuAvailable={mlxGpuAvailable}
                />
              </div>
            )}
          </div>

          {/* Paginated paragraphs */}
          <div
            ref={textContainerRef}
            className="mt-6 md:mt-8 md:max-h-[calc(100dvh-310px)] md:overflow-y-auto md:overscroll-contain md:pr-2 leading-[1.85] md:leading-[1.9] text-[16px] md:text-[17px] text-on-surface font-body"
          >
            {pageParagraphs.map((para) => (
              <p key={para.start} className="mb-4 last:mb-0">
                {Array.from({ length: para.end - para.start }, (_, offset) => {
                  const idx = para.start + offset;
                  const chunk = textChunks[idx];
                  const isActive = idx === currentIndex;
                  const annInfo = annotationIndexMap.get(idx);
                  const isSearchHit =
                    isSearchOpen && inBookQuery.trim() !== '' && searchMatchSet.has(idx);

                  const spanStyle: React.CSSProperties | undefined = isActive
                    ? { backgroundColor: highlightColor }
                    : annInfo?.highlightColor
                      ? { backgroundColor: annInfo.highlightColor }
                      : isSearchHit
                        ? { backgroundColor: 'rgba(248, 160, 16, 0.22)' }
                        : undefined;

                  return (
                    <span
                      key={idx}
                      onClick={() => onSentenceClick(idx)}
                      className={`cursor-pointer transition-colors ${
                        isActive
                          ? 'active-text font-medium'
                          : annInfo?.highlightColor || isSearchHit
                            ? 'rounded px-0.5 hover:opacity-90'
                            : 'hover:bg-surface-container-low rounded px-0.5'
                      } ${
                        !isActive && (annInfo?.hasBookmark || annInfo?.hasNote)
                          ? 'border-b border-secondary/50'
                          : ''
                      }`}
                      style={spanStyle}
                    >
                      {(annInfo?.hasBookmark || annInfo?.hasNote) && (
                        <Icon
                          name={annInfo.hasBookmark ? 'bookmark' : 'sticky_note_2'}
                          className="text-[12px] text-secondary align-middle mr-0.5"
                        />
                      )}
                      {chunk}{' '}
                    </span>
                  );
                })}
              </p>
            ))}
          </div>

          {/* Pagination footer */}
          {pages.length > 0 && (
            <div className="mt-6 pt-4 border-t border-outline-variant/20 flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                disabled={currentPage <= 0}
                onClick={() => setCurrentPage((p) => Math.max(0, p - 1))}
                className="px-4 py-2 rounded-full bg-surface-container-low hover:bg-surface-container disabled:opacity-40 text-on-surface font-label text-xs font-semibold flex items-center gap-1 transition-colors"
              >
                <Icon name="chevron_left" className="text-[16px]" />
                <span>Previous Page</span>
              </button>

              <div className="flex items-center gap-2 text-xs font-label text-on-surface-variant">
                <span>
                  Page {currentPage + 1} of {pages.length}
                </span>
                {activePage?.chapterTitle && (
                  <span className="hidden sm:inline truncate max-w-[200px]">
                    · {activePage.chapterTitle}
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={currentPage >= pages.length - 1}
                onClick={() => setCurrentPage((p) => Math.min(pages.length - 1, p + 1))}
                className="px-4 py-2 rounded-full bg-surface-container-low hover:bg-surface-container disabled:opacity-40 text-on-surface font-label text-xs font-semibold flex items-center gap-1 transition-colors"
              >
                <span>Next Page</span>
                <Icon name="chevron_right" className="text-[16px]" />
              </button>
            </div>
          )}

          {/* Subtle keyboard shortcut hints */}
          <div className="hidden md:flex items-center justify-center gap-4 mt-4 text-[11px] font-label text-on-surface-variant/80 flex-wrap">
            <span>
              <kbd className="px-1.5 py-0.5 rounded bg-surface-container text-[10px]">Space</kbd>{' '}
              play/pause
            </span>
            <span>
              <kbd className="px-1.5 py-0.5 rounded bg-surface-container text-[10px]">←/→</kbd>{' '}
              sentence
            </span>
            <span>
              <kbd className="px-1.5 py-0.5 rounded bg-surface-container text-[10px]">[/]</kbd>{' '}
              speed
            </span>
            <span>
              <kbd className="px-1.5 py-0.5 rounded bg-surface-container text-[10px]">/</kbd>{' '}
              search
            </span>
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
            formatOptions={formatOptions}
            exportEngine={exportEngine}
            onExportEngineChange={onExportEngineChange}
            serverAvailable={serverAvailable}
            fastTtsAvailable={fastTtsAvailable}
            mlxGpuAvailable={mlxGpuAvailable}
          />

          <JobsPanel compact onPlayJob={onPlayJob} lanUrl={lanUrl} />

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

      <ChaptersDrawer
        open={isChaptersOpen}
        onClose={() => setChaptersOpen(false)}
        chapters={chapters}
        totalSentences={activeDoc.totalSentences}
        currentIndex={currentIndex}
        onSelectChapter={jumpToSentenceAndPage}
        onExportChapter={(chapter) => onExportChapter?.(chapter)}
      />

      <AnnotationsDrawer
        open={isAnnotationsOpen}
        onClose={() => setAnnotationsOpen(false)}
        doc={activeDoc}
        annotations={annotations}
        onJumpToSentence={jumpToSentenceAndPage}
        onUpdateNote={(id, note) => {
          const ann = annotations.find((a) => a.id === id);
          if (ann) onSaveNote?.(ann.sentenceIndex, note);
        }}
        onDeleteAnnotation={(id) => onDeleteAnnotation?.(id)}
      />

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
