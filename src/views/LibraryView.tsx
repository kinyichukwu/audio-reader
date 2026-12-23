import React, { useMemo, useState } from 'react';
import { formatRelative, type Document, type DocumentSourceType } from '../types';
import { Icon } from '../components/Icon';

function sourceIcon(sourceType?: DocumentSourceType): string {
  switch (sourceType) {
    case 'epub':
      return 'menu_book';
    case 'url':
      return 'language';
    case 'text':
      return 'article';
    default:
      return 'picture_as_pdf';
  }
}

export const LibraryView: React.FC<{
  documents: Document[];
  searchQuery: string;
  onClearSearch: () => void;
  onOpenDoc: (id: string) => void;
  onDeleteDoc: (id: string) => void;
  onUpload: () => void;
  onOpenPasteModal?: () => void;
  activeDoc: Document | null;
  progress: number;
  minutesLeft: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
}> = ({
  documents,
  searchQuery,
  onClearSearch,
  onOpenDoc,
  onDeleteDoc,
  onUpload,
  onOpenPasteModal,
  activeDoc,
  progress,
  minutesLeft,
  isPlaying,
  onTogglePlay,
}) => {
  const [sort, setSort] = useState<'recent' | 'az' | 'size'>('recent');
  const trimmedQuery = searchQuery.trim().toLowerCase();

  const sorted = useMemo(() => {
    const filtered = trimmedQuery
      ? documents.filter((d) => d.name.toLowerCase().includes(trimmedQuery))
      : [...documents];
    if (sort === 'recent') filtered.sort((a, b) => b.addedAt - a.addedAt);
    if (sort === 'az') filtered.sort((a, b) => a.name.localeCompare(b.name));
    if (sort === 'size') filtered.sort((a, b) => b.totalSentences - a.totalSentences);
    return filtered;
  }, [documents, sort, trimmedQuery]);

  return (
    <div className="p-4 md:p-8 lg:p-12 space-y-6 md:space-y-8">
      <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
        <div>
          <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">
            Digital Library
          </h2>
          <p className="text-on-surface-variant mt-2 max-w-lg text-sm md:text-base">
            Your curated collection of documents, ready for reading or audio conversion.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 self-start md:self-auto">
          <button
            type="button"
            onClick={() => onOpenPasteModal?.()}
            className="px-4 py-2 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold flex items-center gap-1.5 transition-colors"
          >
            <Icon name="content_paste" className="text-[16px]" />
            <span>Paste URL / Text</span>
          </button>
          <div className="flex bg-surface-container-low rounded-full p-1 font-label text-xs">
            {(['recent', 'az', 'size'] as const).map((k) => (
              <button
                key={k}
                onClick={() => setSort(k)}
                className={`px-4 py-2 rounded-full transition-colors ${
                  sort === k
                    ? 'bg-surface-container-lowest text-on-surface shadow-ambient'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {k === 'recent' ? 'Recent' : k === 'az' ? 'A–Z' : 'Size'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {activeDoc ? (
        <div className="bg-surface-container-lowest rounded-2xl p-6 shadow-ambient grid grid-cols-12 gap-6">
          <div className="col-span-12 md:col-span-3 flex justify-center">
            <div className="w-40 h-52 rounded-xl overflow-hidden shadow-ambient-lg bg-surface-container-high">
              {activeDoc.thumbnail ? (
                <img src={activeDoc.thumbnail} alt="" className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-on-surface-variant">
                  <Icon name={sourceIcon(activeDoc.sourceType)} />
                </div>
              )}
            </div>
          </div>
          <div className="col-span-12 md:col-span-6 flex flex-col">
            <span className="text-[10px] tracking-widest uppercase font-label text-tertiary-container font-bold">
              Now Reading
            </span>
            <h3 className="text-2xl font-headline font-bold mt-2 leading-snug line-clamp-2 break-words">
              {activeDoc.name.replace(/\.(pdf|epub)$/i, '')}
            </h3>
            <p className="text-on-surface-variant text-sm mt-2 leading-relaxed">
              {activeDoc.textChunks[0]?.slice(0, 180)}…
            </p>
            <div className="mt-auto pt-4">
              <div className="flex justify-between text-[11px] tracking-wider font-label text-on-surface-variant uppercase">
                <span>Reading Progress</span>
                <span>{progress}%</span>
              </div>
              <div className="mt-2 h-2 bg-surface-container-highest rounded-full overflow-hidden">
                <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
              </div>
            </div>
          </div>
          <div className="col-span-12 md:col-span-3 flex flex-col gap-2 justify-center">
            <button
              onClick={onTogglePlay}
              className="w-full py-3 rounded-full bg-secondary text-on-secondary font-label text-sm font-semibold flex items-center justify-center gap-2 hover:scale-[.98] transition-transform"
            >
              <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[20px]" />
              {isPlaying ? 'Pause' : 'Continue Reading'}
            </button>
            <button
              onClick={() => onOpenDoc(activeDoc.id)}
              className="w-full py-3 rounded-full bg-surface-container-highest text-on-surface font-label text-sm font-semibold hover:bg-surface-container transition-colors"
            >
              Details
            </button>
            <div className="text-xs text-on-surface-variant font-label text-center mt-1">
              {minutesLeft} min remaining
            </div>
          </div>
        </div>
      ) : (
        <div className="bg-surface-container-low rounded-2xl p-10 text-center">
          <h3 className="font-headline font-semibold text-lg">No document selected</h3>
          <p className="text-sm text-on-surface-variant mt-1 font-label">
            Pick one from your uploads below, add a PDF or EPUB, or paste a web article.
          </p>
        </div>
      )}

      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-headline font-semibold text-lg">
            {trimmedQuery ? `Results for "${searchQuery.trim()}"` : 'Recent Uploads'}
          </h3>
          {trimmedQuery && (
            <button
              onClick={onClearSearch}
              className="text-xs font-label text-secondary hover:underline"
            >
              Clear filter
            </button>
          )}
        </div>
        {sorted.length === 0 && (
          <div className="col-span-full text-center py-8 text-on-surface-variant font-label text-sm">
            {trimmedQuery
              ? 'No documents match your search.'
              : 'No documents yet — upload a PDF / EPUB or paste a URL / text to get started.'}
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {sorted.map((doc) => {
            const pct = Math.round((doc.lastReadIndex / Math.max(1, doc.totalSentences)) * 100);
            return (
              <div
                key={doc.id}
                role="button"
                tabIndex={0}
                onClick={() => onOpenDoc(doc.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenDoc(doc.id);
                  }
                }}
                className="text-left bg-surface-container-lowest rounded-2xl p-3 shadow-ambient hover:shadow-ambient-lg transition-shadow group cursor-pointer"
              >
                <div className="aspect-[3/4] rounded-xl overflow-hidden bg-surface-container-high mb-3 relative">
                  {doc.thumbnail ? (
                    <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-on-surface-variant">
                      <Icon name={sourceIcon(doc.sourceType)} />
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 h-1 bg-surface-container-highest">
                    <div className="h-full bg-secondary" style={{ width: `${pct}%` }} />
                  </div>
                </div>
                <div className="text-sm font-medium line-clamp-2 pr-6 relative">
                  {doc.name.replace(/\.(pdf|epub)$/i, '')}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteDoc(doc.id);
                    }}
                    className="absolute -right-1 -top-1 w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-error-container hover:text-on-error-container transition-colors opacity-0 group-hover:opacity-100 focus:opacity-100"
                    aria-label="Delete document"
                  >
                    <Icon name="close" className="text-[16px]" />
                  </button>
                </div>
                <div className="text-[11px] text-on-surface-variant font-label mt-1">
                  Added {formatRelative(doc.addedAt)}
                </div>
              </div>
            );
          })}
          <button
            onClick={onUpload}
            className="min-h-[180px] rounded-2xl bg-surface-container-low flex flex-col items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors font-label text-sm gap-2"
          >
            <Icon name="add_circle" className="text-[32px] text-secondary" />
            Add PDF / EPUB
          </button>
          <button
            type="button"
            onClick={() => onOpenPasteModal?.()}
            className="min-h-[180px] rounded-2xl bg-surface-container-low flex flex-col items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors font-label text-sm gap-2"
          >
            <Icon name="content_paste" className="text-[32px] text-secondary" />
            Paste URL / Text
          </button>
        </div>
      </div>
    </div>
  );
};
