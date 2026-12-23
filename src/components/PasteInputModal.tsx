import React, { useEffect, useState } from 'react';
import { Icon } from './Icon';

type TabMode = 'url' | 'text';

export const PasteInputModal: React.FC<{
  open: boolean;
  onClose: () => void;
  onImportUrl: (url: string) => Promise<void>;
  onImportText: (title: string, text: string) => Promise<void>;
}> = ({ open, onClose, onImportUrl, onImportText }) => {
  const [tab, setTab] = useState<TabMode>('url');
  const [urlInput, setUrlInput] = useState('');
  const [titleInput, setTitleInput] = useState('');
  const [textInput, setTextInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!submitting) {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const switchTab = (next: TabMode) => {
    if (submitting) return;
    setTab(next);
    setError(null);
  };

  const handleSubmitUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setError('Please enter a web article URL.');
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      setError('Enter a valid URL starting with http:// or https://.');
      return;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      setError('Only http:// and https:// URLs are supported.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      await onImportUrl(parsed.toString());
      setUrlInput('');
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to fetch article from URL.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitText = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedText = textInput.trim();
    if (!trimmedText) {
      setError('Please paste some text to import.');
      return;
    }

    const derivedTitle =
      titleInput.trim() ||
      trimmedText
        .split(/\s+/)
        .slice(0, 6)
        .join(' ')
        .slice(0, 60) ||
      'Pasted Text';

    setError(null);
    setSubmitting(true);
    try {
      await onImportText(derivedTitle, trimmedText);
      setTitleInput('');
      setTextInput('');
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to import pasted text.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center p-0 md:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Import web article or pasted text"
    >
      <div
        className="fixed inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={() => {
          if (!submitting) onClose();
        }}
        aria-hidden="true"
      />

      <div className="relative z-10 w-full md:max-w-lg bg-surface-container-lowest text-on-surface rounded-t-3xl md:rounded-3xl p-6 shadow-2xl border border-outline-variant/25 safe-bottom">
        {/* Header */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-secondary-container text-on-secondary-container flex items-center justify-center shrink-0">
              <Icon name="post_add" className="text-[20px]" />
            </div>
            <div>
              <h2 className="font-headline font-bold text-lg">Add Article or Text</h2>
              <p className="text-xs font-label text-on-surface-variant">
                Import a clean web article or paste any text to read and listen
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              if (!submitting) onClose();
            }}
            disabled={submitting}
            aria-label="Close modal"
            className="w-9 h-9 rounded-full bg-surface-container-low hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-colors disabled:opacity-40"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        {/* Tabs */}
        <div
          role="tablist"
          aria-label="Import source type"
          className="mt-5 grid grid-cols-2 gap-1 bg-surface-container-low rounded-full p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'url'}
            onClick={() => switchTab('url')}
            disabled={submitting}
            className={`py-2 px-3 rounded-full font-label text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
              tab === 'url'
                ? 'bg-secondary text-on-secondary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <Icon name="link" className="text-[16px]" />
            <span>Web Article URL</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'text'}
            onClick={() => switchTab('text')}
            disabled={submitting}
            className={`py-2 px-3 rounded-full font-label text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
              tab === 'text'
                ? 'bg-secondary text-on-secondary'
                : 'text-on-surface-variant hover:text-on-surface'
            }`}
          >
            <Icon name="content_paste" className="text-[16px]" />
            <span>Paste Text</span>
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 rounded-xl bg-error-container/35 text-on-error-container px-4 py-2.5 text-xs font-label flex items-start gap-2"
          >
            <Icon name="error_outline" className="text-[16px] shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {tab === 'url' ? (
          <form onSubmit={handleSubmitUrl} className="mt-5 space-y-4">
            <div>
              <label
                htmlFor="aa-ingest-url"
                className="block text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2"
              >
                Article URL
              </label>
              <input
                id="aa-ingest-url"
                type="url"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="https://example.com/essay"
                disabled={submitting}
                autoFocus
                className="w-full rounded-xl bg-surface-container-low border border-outline-variant/40 focus:border-secondary px-3.5 py-2.5 text-sm font-body text-on-surface placeholder:text-on-surface-variant/60 outline-none"
              />
              <p className="mt-2 text-[11px] font-label text-on-surface-variant">
                Uses local server extraction (Readability) to strip ads, menus, and boilerplate.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="px-4 py-2 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold transition-colors disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-5 py-2 rounded-full bg-secondary text-on-secondary font-label text-xs font-semibold flex items-center gap-1.5 hover:opacity-95 transition-opacity disabled:opacity-60"
              >
                {submitting ? (
                  <>
                    <Icon name="hourglass_top" className="text-[15px]" />
                    <span>Fetching…</span>
                  </>
                ) : (
                  <>
                    <Icon name="download" className="text-[15px]" />
                    <span>Import Article</span>
                  </>
                )}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmitText} className="mt-5 space-y-4">
            <div>
              <label
                htmlFor="aa-paste-title"
                className="block text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2"
              >
                Title <span className="normal-case opacity-70">(optional)</span>
              </label>
              <input
                id="aa-paste-title"
                type="text"
                value={titleInput}
                onChange={(e) => setTitleInput(e.target.value)}
                placeholder="My Notes or Article Title"
                disabled={submitting}
                className="w-full rounded-xl bg-surface-container-low border border-outline-variant/40 focus:border-secondary px-3.5 py-2 text-sm font-body text-on-surface placeholder:text-on-surface-variant/60 outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="aa-paste-body"
                className="block text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2"
              >
                Text Content
              </label>
              <textarea
                id="aa-paste-body"
                rows={7}
                value={textInput}
                onChange={(e) => {
                  setTextInput(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="Paste any article, essay, notes, or chapter text here…"
                disabled={submitting}
                autoFocus
                className="w-full rounded-xl bg-surface-container-low border border-outline-variant/40 focus:border-secondary px-3.5 py-2.5 text-sm font-body text-on-surface placeholder:text-on-surface-variant/60 outline-none resize-y"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="px-4 py-2 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface font-label text-xs font-semibold transition-colors disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-5 py-2 rounded-full bg-secondary text-on-secondary font-label text-xs font-semibold flex items-center gap-1.5 hover:opacity-95 transition-opacity disabled:opacity-60"
              >
                {submitting ? (
                  <>
                    <Icon name="hourglass_top" className="text-[15px]" />
                    <span>Importing…</span>
                  </>
                ) : (
                  <>
                    <Icon name="menu_book" className="text-[15px]" />
                    <span>Open in Reader</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
