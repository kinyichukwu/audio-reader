import React from 'react';
import type { InstallState } from '../install';
import type { JobRecord } from '../jobs';
import {
  estimateMinutes,
  formatRelative,
  type Document,
  type DocumentSourceType,
  type VoiceOption,
} from '../types';
import { Icon } from '../components/Icon';
import { InstallPromptCard } from '../components/InstallPromptCard';
import { JobsPanel } from '../components/JobsPanel';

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

export const DashboardView: React.FC<{
  documents: Document[];
  totalListenedMin: number;
  activeVoice: VoiceOption;
  onUpload: () => void;
  onBrowseLibrary: () => void;
  onOpenDoc: (id: string, autoPlay?: boolean) => void;
  onTogglePlay: () => void;
  isPlaying: boolean;
  activeDocId: string | null;
  dropActive: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  install: InstallState | null;
  installDismissed: boolean;
  onDismissInstall: () => void;
  onOpenPasteModal?: () => void;
  onPlayJob?: (job: JobRecord) => void;
  lanUrl?: string | null;
}> = ({
  documents,
  totalListenedMin,
  activeVoice,
  onUpload,
  onBrowseLibrary,
  onOpenDoc,
  onTogglePlay,
  isPlaying,
  activeDocId,
  dropActive,
  onDragOver,
  onDragLeave,
  onDrop,
  install,
  installDismissed,
  onDismissInstall,
  onOpenPasteModal,
  onPlayJob,
  lanUrl,
}) => {
  const weeklyGoalH = 20;
  const listenedH = Math.min(weeklyGoalH, totalListenedMin / 60);
  const goalPct = Math.round((listenedH / weeklyGoalH) * 100);
  const recent = documents.slice(0, 3);

  return (
    <div className="p-4 md:p-8 lg:p-12 grid grid-cols-12 gap-4 md:gap-6">
      <div className="col-span-12 lg:col-span-8 space-y-6">
        <div>
          <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">
            Welcome back, Curator.
          </h2>
          <p className="text-on-surface-variant mt-2 max-w-md text-sm md:text-base">
            Your library has {documents.length} document{documents.length === 1 ? '' : 's'} ready to
            listen to or export as audio.
          </p>
        </div>

        <InstallPromptCard
          install={install}
          dismissed={installDismissed}
          onDismiss={onDismissInstall}
        />

        <div
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          className={`rounded-2xl p-6 md:p-12 flex flex-col items-center justify-center text-center transition-colors ${
            dropActive ? 'bg-secondary-container' : 'bg-surface-container-low'
          }`}
        >
          <div className="w-16 h-16 rounded-2xl bg-surface-container-lowest flex items-center justify-center mb-5 shadow-ambient">
            <Icon name="upload_file" className="text-[28px] text-secondary" />
          </div>
          <h3 className="text-xl font-headline font-semibold">
            Architect your auditory experience
          </h3>
          <p className="text-sm text-on-surface-variant mt-1">
            <span className="hidden md:inline">Drag and drop your PDF or EPUB here, or </span>
            <span className="md:hidden">Tap </span>
            select a file or paste a web article / text below. Max 50MB.
          </p>
          <div className="flex flex-wrap justify-center gap-3 mt-6">
            <button
              onClick={onUpload}
              className="px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold flex items-center gap-2 hover:scale-[.98] transition-transform"
            >
              <Icon name="cloud_upload" className="text-[18px]" />
              Select PDF / EPUB
            </button>
            <button
              type="button"
              onClick={() => onOpenPasteModal?.()}
              className="px-5 py-2.5 bg-surface-container-lowest text-on-surface rounded-full font-label text-sm font-semibold flex items-center gap-2 hover:bg-surface-container transition-colors shadow-ambient"
            >
              <Icon name="content_paste" className="text-[18px]" />
              Paste URL / Text
            </button>
            <button
              onClick={onBrowseLibrary}
              className="px-5 py-2.5 bg-surface-container-highest text-on-surface rounded-full font-label text-sm font-semibold hover:bg-surface-container transition-colors"
            >
              Browse Library
            </button>
          </div>
        </div>

        <JobsPanel compact onPlayJob={onPlayJob} lanUrl={lanUrl} />

        <div>
          <div className="flex items-center justify-between mb-4">
            <h3 className="font-headline font-semibold text-lg">Recent Curations</h3>
            <button
              onClick={onBrowseLibrary}
              className="text-sm font-label text-secondary hover:underline"
            >
              View All Documents
            </button>
          </div>
          {recent.length === 0 ? (
            <div className="bg-surface-container-low rounded-2xl p-10 text-center text-on-surface-variant font-label text-sm">
              Your uploaded documents will appear here.
            </div>
          ) : (
            <div className="space-y-3">
              {recent.map((doc) => {
                const pct = Math.round((doc.lastReadIndex / Math.max(1, doc.totalSentences)) * 100);
                const minsLeft = estimateMinutes(doc.totalSentences, doc.lastReadIndex, 1);
                return (
                  <div
                    key={doc.id}
                    className="bg-surface-container-lowest rounded-2xl p-4 flex items-center gap-4 shadow-ambient hover:shadow-ambient-lg transition-shadow cursor-pointer"
                    onClick={() => onOpenDoc(doc.id)}
                  >
                    <div className="w-14 h-16 rounded-lg bg-surface-container-high overflow-hidden flex items-center justify-center shrink-0">
                      {doc.thumbnail ? (
                        <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <Icon name={sourceIcon(doc.sourceType)} className="text-on-surface-variant" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{doc.name.replace(/\.(pdf|epub)$/i, '')}</div>
                      <div className="text-xs text-on-surface-variant font-label mt-1">
                        Added {formatRelative(doc.addedAt)} • {minsLeft} min left • {pct}% read
                      </div>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        if (doc.id === activeDocId) onTogglePlay();
                        else onOpenDoc(doc.id, true);
                      }}
                      aria-label={`${doc.id === activeDocId && isPlaying ? 'Pause' : 'Play'} ${doc.name}`}
                      className="w-11 h-11 rounded-full bg-secondary text-on-secondary flex items-center justify-center hover:scale-[.97] transition-transform shrink-0"
                    >
                      <Icon
                        name={doc.id === activeDocId && isPlaying ? 'pause' : 'play_arrow'}
                        className="text-[22px]"
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="col-span-12 lg:col-span-4 space-y-4">
        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-secondary-container flex items-center justify-center shrink-0">
              <Icon name="lightbulb" className="text-[18px] text-secondary" />
            </div>
            <div>
              <div className="font-semibold font-label text-sm">Pro Tip</div>
              <p className="text-xs text-on-surface-variant mt-1 leading-relaxed">
                Click any sentence in the reader to jump playback there instantly, or scan the QR
                code in Settings to open your library on your phone.
              </p>
            </div>
          </div>
        </div>

        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="font-headline font-semibold">Reading Velocity</div>
          <div className="mt-4">
            <div className="flex justify-between text-[11px] tracking-wider font-label text-on-surface-variant uppercase">
              <span>Weekly Goal</span>
              <span>{goalPct}%</span>
            </div>
            <div className="mt-2 h-2 bg-surface-container-highest rounded-full overflow-hidden">
              <div
                className="h-full bg-secondary rounded-full transition-all"
                style={{ width: `${goalPct}%` }}
              />
            </div>
            <div className="text-xs text-on-surface-variant mt-2 font-label">
              {listenedH.toFixed(1)} of {weeklyGoalH} hours listened
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 mt-5">
            <div>
              <div className="text-2xl font-headline font-bold">{documents.length}</div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                Books Managed
              </div>
            </div>
            <div>
              <div className="text-2xl font-headline font-bold">
                {Math.floor(totalListenedMin / 60)}h {Math.round(totalListenedMin % 60)}m
              </div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                Total Listening
              </div>
            </div>
          </div>
        </div>

        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="font-headline font-semibold">Listening Tips</div>
          <div className="mt-3 space-y-3">
            <div className="bg-surface-container-lowest rounded-xl p-3 text-xs font-label text-on-surface-variant">
              Export long PDFs to MP3 on your computer, then download them on your phone from Audio
              Jobs for uninterrupted offline playback.
            </div>
            <div className="bg-surface-container-lowest rounded-xl p-3 text-xs font-label text-on-surface-variant">
              Try Premium Kokoro voices like <span className="text-secondary font-semibold">Heart</span>,{' '}
              <span className="text-secondary font-semibold">Michael</span>, or{' '}
              <span className="text-secondary font-semibold">Fable</span> for book-length narration.
            </div>
          </div>
        </div>

        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="flex items-center justify-between">
            <div className="font-headline font-semibold">Active Voice</div>
            {activeVoice.tier && (
              <span className="text-[10px] tracking-widest uppercase font-label text-tertiary-container">
                {activeVoice.tier}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 mt-3">
            <div className="w-10 h-10 rounded-xl bg-secondary-container flex items-center justify-center">
              <Icon name="record_voice_over" className="text-secondary" />
            </div>
            <div>
              <div className="font-semibold">{activeVoice.name}</div>
              <div className="text-xs text-on-surface-variant font-label">
                {activeVoice.description}
              </div>
            </div>
          </div>
          <div className="mt-3 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
            <div className="h-full w-2/3 bg-primary-gradient rounded-full" />
          </div>
        </div>
      </div>
    </div>
  );
};
