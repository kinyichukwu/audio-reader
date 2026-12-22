import React, { useCallback, useEffect, useState } from 'react';
import { deleteSummary, getSummary, putSummary } from '../summaries';
import { extractiveSummarize, pickTopN } from '../summarize';
import type { Document } from '../types';
import { Icon } from './Icon';

type SummaryState =
  | { kind: 'loading' }
  | {
      kind: 'done';
      sentences: string[];
      totalSentences: number;
      totalWords: number;
      generatedAt: number;
    }
  | { kind: 'error'; message: string };

export const SummaryPanel: React.FC<{
  doc: Document;
  onClose: () => void;
}> = ({ doc, onClose }) => {
  const [state, setState] = useState<SummaryState>({ kind: 'loading' });

  const generate = useCallback(
    async (isRegenerate: boolean) => {
      if (isRegenerate) await deleteSummary(doc.id).catch(() => {});
      setState({ kind: 'loading' });

      await new Promise((r) => setTimeout(r, 30));

      try {
        const topN = pickTopN(doc.textChunks.length);
        const { selected, totalSentences, totalWords } = extractiveSummarize(doc.textChunks, topN);

        const summary = selected.join('\n');
        const generatedAt = Date.now();
        putSummary({
          docId: doc.id,
          summary,
          generatedAt,
          totalSentences,
          totalWords,
        }).catch(console.error);
        setState({ kind: 'done', sentences: selected, totalSentences, totalWords, generatedAt });
      } catch (err) {
        setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    },
    [doc],
  );

  useEffect(() => {
    let active = true;
    getSummary(doc.id)
      .then((cached) => {
        if (!active) return;
        if (cached) {
          setState({
            kind: 'done',
            sentences: cached.summary.split('\n'),
            totalSentences: cached.totalSentences,
            totalWords: cached.totalWords,
            generatedAt: cached.generatedAt,
          });
        } else {
          void generate(false);
        }
      })
      .catch(() => void generate(false));
    return () => {
      active = false;
    };
  }, [doc.id, generate]);

  const formatDate = (ts: number) =>
    new Date(ts).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

  return (
    <>
      <div
        className="fixed inset-0 bg-black/30 z-40 backdrop-blur-[2px]"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        className="fixed right-0 top-0 h-full w-full max-w-[480px] bg-surface z-50 flex flex-col shadow-2xl"
        role="dialog"
        aria-label="Key Passages"
        style={{ animation: 'slideInRight 220ms ease-out' }}
      >
        <div className="flex items-center gap-3 px-5 py-4 border-b border-surface-container safe-top">
          <div className="w-8 h-8 rounded-xl bg-secondary-container flex items-center justify-center shrink-0">
            <Icon name="auto_awesome" className="text-[18px] text-secondary" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="font-headline font-semibold text-sm">Key Passages</div>
            <div className="text-[11px] text-on-surface-variant font-label truncate">
              {doc.name.replace(/\.pdf$/i, '')}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {state.kind === 'done' && (
              <button
                onClick={() => void generate(true)}
                title="Regenerate"
                className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
              >
                <Icon name="refresh" className="text-[18px]" />
              </button>
            )}
            <button
              onClick={onClose}
              aria-label="Close"
              className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
            >
              <Icon name="close" className="text-[20px]" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {state.kind === 'loading' && (
            <div className="flex items-center gap-3 py-12 justify-center text-on-surface-variant">
              <span
                className="material-symbols-outlined text-[20px]"
                style={{ animation: 'spin 1.4s linear infinite' }}
              >
                progress_activity
              </span>
              <span className="text-sm font-label">Extracting key passages…</span>
            </div>
          )}

          {state.kind === 'error' && (
            <div className="flex flex-col items-center justify-center text-center gap-4 py-12">
              <Icon name="error_outline" className="text-[32px] text-error" />
              <p className="text-sm text-on-surface-variant font-label max-w-xs">{state.message}</p>
              <button
                onClick={() => void generate(false)}
                className="px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold"
              >
                Retry
              </button>
            </div>
          )}

          {state.kind === 'done' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-[11px] font-label text-on-surface-variant">
                <Icon name="check_circle" className="text-[14px] text-secondary" />
                <span>
                  {state.totalSentences <= 15
                    ? `Short document — showing all ${state.totalSentences} sentences`
                    : state.sentences.length === 1
                      ? `Extracted from ${state.totalSentences} sentences · ${state.totalWords.toLocaleString()} words`
                      : `${state.sentences.length} of ${state.totalSentences} sentences · ${state.totalWords.toLocaleString()} words total`}
                </span>
                <span className="ml-auto">{formatDate(state.generatedAt)}</span>
              </div>

              <div className="flex items-center gap-1.5 text-[10px] font-label text-on-surface-variant/60">
                <Icon name="lock" className="text-[12px]" />
                <span>Extracted locally · no data leaves your device</span>
              </div>

              <div className="space-y-3">
                {state.sentences.map((sentence, i) => (
                  <div
                    key={i}
                    className="flex gap-3 items-start bg-surface-container-low rounded-xl p-3"
                  >
                    <span className="text-[10px] font-label text-on-surface-variant/50 mt-0.5 shrink-0 w-4 text-right">
                      {i + 1}
                    </span>
                    <p className="text-sm text-on-surface font-body leading-relaxed">{sentence}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </aside>

      <style>{`
        @keyframes slideInRight {
          from { transform: translateX(100%); }
          to   { transform: translateX(0); }
        }
        @keyframes spin {
          from { transform: rotate(0deg); }
          to   { transform: rotate(360deg); }
        }
      `}</style>
    </>
  );
};
