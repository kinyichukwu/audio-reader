import React, { useEffect, useMemo, useState } from 'react';
import {
  exportAnnotationsMarkdown,
  type AnnotationKind,
  type AnnotationRecord,
} from '../annotations';
import { downloadBlob } from '../audio';
import type { DocumentRecord } from '../library';
import { Icon } from './Icon';

type FilterTab = 'all' | AnnotationKind;

const FILTER_TABS: Array<{ id: FilterTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'bookmark', label: 'Bookmarks' },
  { id: 'highlight', label: 'Highlights' },
  { id: 'note', label: 'Notes' },
];

const KIND_META: Record<AnnotationKind, { label: string; icon: string }> = {
  bookmark: { label: 'Bookmark', icon: 'bookmark' },
  highlight: { label: 'Highlight', icon: 'ink_highlighter' },
  note: { label: 'Note', icon: 'sticky_note_2' },
};

export const AnnotationsDrawer: React.FC<{
  open: boolean;
  onClose: () => void;
  doc: DocumentRecord;
  annotations: AnnotationRecord[];
  onJumpToSentence: (sentenceIndex: number) => void;
  onUpdateNote: (id: string, note: string) => void;
  onDeleteAnnotation: (id: string) => void;
}> = ({
  open,
  onClose,
  doc,
  annotations,
  onJumpToSentence,
  onUpdateNote,
  onDeleteAnnotation,
}) => {
  const [filter, setFilter] = useState<FilterTab>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) {
      setEditingId(null);
      setDraftNote('');
      setCopied(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (editingId !== null) {
          setEditingId(null);
          setDraftNote('');
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, editingId, onClose]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [copied]);

  const sorted = useMemo(
    () =>
      [...annotations].sort(
        (a, b) => a.sentenceIndex - b.sentenceIndex || a.createdAt - b.createdAt,
      ),
    [annotations],
  );

  const counts = useMemo(() => {
    const c = { all: sorted.length, bookmark: 0, highlight: 0, note: 0 };
    for (const item of sorted) {
      c[item.kind] += 1;
    }
    return c;
  }, [sorted]);

  const filtered = useMemo(() => {
    if (filter === 'all') return sorted;
    return sorted.filter((item) => item.kind === filter);
  }, [sorted, filter]);

  if (!open) return null;

  const cleanDocTitle = (doc.name || 'Document').replace(/\.(pdf|epub)$/i, '');

  const handleExportMarkdown = () => {
    const md = exportAnnotationsMarkdown(doc, sorted);
    const stem =
      cleanDocTitle
        .replace(/[\\/:*?"<>|]+/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100) || 'document';
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    downloadBlob(blob, `${stem}-annotations.md`);
  };

  const handleCopyMarkdown = async () => {
    const md = exportAnnotationsMarkdown(doc, sorted);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(md);
        setCopied(true);
      }
    } catch {
      // Clipboard API unavailable or blocked
    }
  };

  const startEdit = (item: AnnotationRecord) => {
    setEditingId(item.id);
    setDraftNote(item.note ?? '');
  };

  const saveEdit = (id: string) => {
    onUpdateNote(id, draftNote.trim());
    setEditingId(null);
    setDraftNote('');
  };

  return (
    <>
      <div
        className="fixed inset-0 bg-black/35 z-40 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        className="fixed right-0 top-0 h-full w-full max-w-[460px] bg-surface text-on-surface z-50 flex flex-col shadow-2xl border-l border-outline-variant/20"
        role="dialog"
        aria-modal="true"
        aria-label="Annotations"
        style={{ animation: 'aaSlideInRight 200ms ease-out' }}
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-5 py-4 border-b border-outline-variant/20 safe-top">
          <div className="w-9 h-9 rounded-xl bg-tertiary-container/60 text-on-tertiary-container flex items-center justify-center shrink-0">
            <Icon name="bookmarks" className="text-[20px]" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="font-headline font-bold text-base">Annotations</h2>
            <p className="text-[11px] font-label text-on-surface-variant truncate">
              {cleanDocTitle} · {sorted.length} {sorted.length === 1 ? 'item' : 'items'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close annotations drawer"
            className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        {/* Filter tabs + Export bar */}
        <div className="px-4 pt-3 pb-2 border-b border-outline-variant/15 space-y-2.5">
          <div
            role="tablist"
            aria-label="Filter annotations"
            className="grid grid-cols-4 gap-1 bg-surface-container-low rounded-full p-1"
          >
            {FILTER_TABS.map((tab) => {
              const active = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(tab.id)}
                  className={`py-1.5 px-2 rounded-full font-label text-[11px] transition-colors truncate ${
                    active
                      ? 'bg-secondary text-on-secondary font-semibold'
                      : 'text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  {tab.label} ({counts[tab.id]})
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportMarkdown}
              className="flex-1 py-2 px-3 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
            >
              <Icon name="download" className="text-[15px]" />
              <span>Export Markdown</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              className="flex-1 py-2 px-3 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
            >
              <Icon name={copied ? 'check' : 'content_copy'} className="text-[15px]" />
              <span>{copied ? 'Copied!' : 'Copy Markdown'}</span>
            </button>
          </div>
        </div>

        {/* Annotations list */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3 safe-bottom">
          {filtered.length === 0 ? (
            <div className="rounded-2xl bg-surface-container-low p-6 text-center">
              <div className="w-11 h-11 rounded-2xl bg-surface-container mx-auto flex items-center justify-center text-on-surface-variant">
                <Icon name="bookmark_border" className="text-[22px]" />
              </div>
              <p className="mt-3 font-label text-sm font-semibold text-on-surface">
                {sorted.length === 0
                  ? 'No bookmarks, highlights, or notes yet'
                  : `No ${filter}s yet`}
              </p>
              <p className="mt-1 text-xs font-label text-on-surface-variant">
                Select any sentence while reading to bookmark, highlight, or add a note.
              </p>
            </div>
          ) : (
            filtered.map((item) => {
              const meta = KIND_META[item.kind] ?? KIND_META.note;
              const isEditing = editingId === item.id;

              return (
                <div
                  key={item.id}
                  className="rounded-2xl bg-surface-container-low p-3.5 space-y-2.5 border border-outline-variant/15"
                >
                  {/* Card header */}
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        onJumpToSentence(item.sentenceIndex);
                        onClose();
                      }}
                      className="flex items-center gap-2 min-w-0 text-left group"
                    >
                      <span
                        className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0 bg-surface-container-lowest"
                        style={
                          item.kind === 'highlight' && item.color
                            ? { backgroundColor: item.color }
                            : undefined
                        }
                      >
                        <Icon name={meta.icon} className="text-[14px] text-secondary" />
                      </span>
                      <span className="text-[11px] font-label font-semibold text-secondary group-hover:underline truncate">
                        {meta.label} · Sentence {item.sentenceIndex + 1}
                        {item.chapterTitle ? ` · ${item.chapterTitle}` : ''}
                      </span>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => startEdit(item)}
                        title={item.note ? 'Edit note' : 'Add note'}
                        aria-label={`Edit note for sentence ${item.sentenceIndex + 1}`}
                        className="w-7 h-7 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-colors"
                      >
                        <Icon name="edit" className="text-[15px]" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteAnnotation(item.id)}
                        title="Delete annotation"
                        aria-label={`Delete annotation for sentence ${item.sentenceIndex + 1}`}
                        className="w-7 h-7 rounded-full hover:bg-error-container/50 flex items-center justify-center text-on-surface-variant hover:text-error transition-colors"
                      >
                        <Icon name="delete_outline" className="text-[15px]" />
                      </button>
                    </div>
                  </div>

                  {/* Quoted sentence */}
                  <button
                    type="button"
                    onClick={() => {
                      onJumpToSentence(item.sentenceIndex);
                      onClose();
                    }}
                    className="block w-full text-left pl-3 border-l-2 border-secondary/40 text-xs font-body text-on-surface leading-relaxed hover:opacity-85 transition-opacity"
                  >
                    {item.sentenceText}
                  </button>

                  {/* Note body or inline editor */}
                  {isEditing ? (
                    <div className="space-y-2 pt-1">
                      <textarea
                        rows={3}
                        value={draftNote}
                        onChange={(e) => setDraftNote(e.target.value)}
                        placeholder="Write your note…"
                        autoFocus
                        className="w-full rounded-xl bg-surface-container-lowest border border-outline-variant/40 focus:border-secondary px-3 py-2 text-xs font-body text-on-surface outline-none resize-y"
                      />
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(null);
                            setDraftNote('');
                          }}
                          className="px-3 py-1 rounded-full bg-surface-container text-on-surface font-label text-[11px] font-semibold"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => saveEdit(item.id)}
                          className="px-3 py-1 rounded-full bg-secondary text-on-secondary font-label text-[11px] font-semibold"
                        >
                          Save
                        </button>
                      </div>
                    </div>
                  ) : (
                    item.note &&
                    item.note.trim() && (
                      <p className="text-xs font-label text-on-surface-variant bg-surface-container-lowest rounded-xl px-3 py-2 whitespace-pre-wrap">
                        {item.note}
                      </p>
                    )
                  )}
                </div>
              );
            })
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
