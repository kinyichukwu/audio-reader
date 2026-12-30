import React, { useEffect, useState } from 'react';
import {
  computeJobEtaSeconds,
  deleteJob as deleteTtsJob,
  downloadJob as downloadTtsJob,
  formatEta,
  getM4bProgress,
  listJobs,
  pauseJob as pauseTtsJob,
  resumeJob as resumeTtsJob,
  streamJobLive,
  subscribe as subscribeJobs,
  type JobRecord,
} from '../jobs';
import { Icon } from './Icon';

const STATUS_COLOR: Record<JobRecord['status'], string> = {
  running: 'text-secondary',
  paused: 'text-on-surface-variant',
  done: 'text-primary',
  error: 'text-error',
  cancelled: 'text-on-surface-variant',
  interrupted: 'text-error',
};

const STATUS_LABEL: Record<JobRecord['status'], string> = {
  running: 'Rendering',
  paused: 'Paused',
  done: 'Ready',
  error: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Server stopped',
};

export const JobsPanel: React.FC<{
  compact?: boolean;
  onPlayJob?: (job: JobRecord) => void;
  lanUrl?: string | null;
}> = ({ compact = false, onPlayJob, lanUrl }) => {
  const [, force] = useState(0);
  const [rssCopied, setRssCopied] = useState(false);

  useEffect(() => subscribeJobs(() => force((t) => t + 1)), []);

  useEffect(() => {
    if (!rssCopied) return;
    const t = window.setTimeout(() => setRssCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [rssCopied]);

  const jobs = listJobs();
  if (jobs.length === 0) return null;

  const baseUrl =
    lanUrl?.replace(/\/$/, '') ||
    (typeof window !== 'undefined' ? window.location.origin : '');
  const rssUrl = baseUrl ? `${baseUrl}/api/podcast.xml` : '/api/podcast.xml';

  const handleCopyRss = async () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(rssUrl);
        setRssCopied(true);
      }
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-3 gap-2">
        <h3 className="font-headline font-semibold text-lg">
          Audio Jobs
          <span className="ml-2 text-xs font-label text-on-surface-variant">
            {jobs.filter((j) => j.status === 'running').length} running
          </span>
        </h3>
        {!compact && (
          <span className="text-[11px] font-label text-on-surface-variant">
            Persisted — survives refresh &amp; syncs across devices
          </span>
        )}
      </div>

      <div className="space-y-2">
        {jobs.map((j) => (
          <JobRow key={j.id} job={j} compact={compact} onPlayJob={onPlayJob} />
        ))}
      </div>

      <div className="mt-2.5 rounded-xl bg-surface-container-low px-3 py-2 flex items-center gap-2 text-[11px] font-label">
        <Icon name="rss_feed" className="text-[15px] text-secondary shrink-0" />
        <span className="font-semibold text-on-surface shrink-0">Podcast RSS</span>
        <code className="flex-1 min-w-0 truncate font-mono text-[10px] text-on-surface-variant">
          {rssUrl}
        </code>
        <button
          type="button"
          onClick={() => void handleCopyRss()}
          title="Copy Private Podcast RSS URL"
          aria-label="Copy Podcast RSS URL"
          className="px-2.5 py-1 rounded-full bg-surface-container-lowest hover:bg-surface-container text-on-surface font-semibold flex items-center gap-1 shrink-0 transition-colors"
        >
          <Icon name={rssCopied ? 'check' : 'content_copy'} className="text-[13px]" />
          <span>{rssCopied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
    </div>
  );
};

const JobRow: React.FC<{
  job: JobRecord;
  compact?: boolean;
  onPlayJob?: (job: JobRecord) => void;
}> = ({ job, onPlayJob }) => {
  const [mp3Progress, setMp3Progress] = useState<number | null>(null);
  const m4bProgress = getM4bProgress(job.id);
  const pct = Math.round((job.completedCount / Math.max(1, job.totalSentences)) * 100);
  const etaSeconds = job.status === 'running' ? (job.etaSeconds ?? computeJobEtaSeconds(job)) : undefined;
  const etaLabel = etaSeconds != null && etaSeconds > 0 ? formatEta(etaSeconds) : '';

  return (
    <div className="rounded-2xl bg-surface-container-lowest p-4 shadow-ambient">
      <div className={`flex gap-3 ${job.status === 'done' ? 'flex-col' : 'items-start justify-between'}`}>
        <div className="min-w-0 flex-1">
          <div className="font-label text-sm font-semibold truncate">{job.title}</div>
          <div className="mt-0.5 text-[11px] font-label text-on-surface-variant flex gap-3 flex-wrap">
            <span className={STATUS_COLOR[job.status]}>
              {job.status === 'done' && job.failedCount ? 'Partial audio' : STATUS_LABEL[job.status]}
            </span>
            <span>
              {job.completedCount} / {job.totalSentences} chunks
            </span>
            {etaLabel && <span className="text-secondary font-medium">{etaLabel}</span>}
            <span>
              {job.engine === 'fast' ? 'Fast' : job.engine === 'kokoro' ? 'Kokoro' : job.voice}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {job.status === 'running' && (
            <>
              {!job.serverDownload && (
                <button
                  title="Stream WAV to disk as it generates"
                  onClick={() =>
                    streamJobLive(job.id).catch((err: Error) => {
                      if (err.name !== 'AbortError') alert(`Live stream failed: ${err.message}`);
                    })
                  }
                  className="w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-surface-container transition-colors"
                >
                  <Icon name="download_for_offline" className="text-[16px]" />
                </button>
              )}
              <button
                title="Pause (keeps what's synthesized so far)"
                onClick={() => pauseTtsJob(job.id).catch(() => {})}
                className="w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-surface-container transition-colors"
              >
                <Icon name="pause" className="text-[16px]" />
              </button>
            </>
          )}
          {(job.status === 'paused' || job.status === 'interrupted') && (
            <button
              title={job.status === 'interrupted' ? 'Resume synthesis' : 'Resume'}
              onClick={() =>
                resumeTtsJob(job.id).catch((err: Error) => alert(`Couldn't resume: ${err.message}`))
              }
              className="w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-surface-container transition-colors"
            >
              <Icon
                name={job.status === 'interrupted' ? 'restart_alt' : 'play_arrow'}
                className="text-[16px]"
              />
            </button>
          )}
          {job.status === 'done' && (
            <>
              <button
                type="button"
                title="Play audiobook"
                aria-label={`Play ${job.title}`}
                onClick={() => onPlayJob?.(job)}
                className="w-8 h-8 rounded-full bg-secondary-container text-on-secondary-container flex items-center justify-center hover:scale-[.96] transition-transform"
              >
                <Icon name="play_arrow" className="text-[18px]" />
              </button>
              {job.m4bAvailable && !job.failedCount && (
                <button
                  type="button"
                  title="Download M4B audiobook"
                  disabled={m4bProgress !== undefined}
                  onClick={() => downloadTtsJob(job.id, 'm4b').catch((err: Error) => alert(err.message))}
                  className="px-3 h-8 rounded-full bg-secondary text-on-secondary font-label text-[11px] font-semibold disabled:opacity-60 disabled:cursor-wait"
                >
                  M4B{m4bProgress !== undefined && ` ${m4bProgress}%`}
                </button>
              )}
              <button
                title={mp3Progress !== null ? `Encoding… ${mp3Progress}%` : 'Download MP3 (10x smaller)'}
                disabled={mp3Progress !== null}
                onClick={() => {
                  setMp3Progress(0);
                  downloadTtsJob(job.id, 'mp3', 150, (p) => setMp3Progress(p))
                    .catch((err: Error) => alert(`MP3 Download failed: ${err.message}`))
                    .finally(() => setMp3Progress(null));
                }}
                className="px-3 h-8 rounded-full bg-surface-container-low text-on-surface flex items-center justify-center hover:bg-surface-container transition-colors disabled:opacity-60 disabled:cursor-wait relative overflow-hidden"
              >
                {mp3Progress !== null ? (
                  <>
                    <span
                      className="absolute inset-0 bg-black/20 origin-left transition-transform"
                      style={{ transform: `scaleX(${mp3Progress / 100})` }}
                    />
                    <span className="relative text-[9px] font-bold">{mp3Progress}%</span>
                  </>
                ) : (
                  <span className="text-[11px] font-semibold">MP3</span>
                )}
              </button>
              <button
                title="Download WAV (high quality)"
                onClick={() =>
                  downloadTtsJob(job.id, 'wav').catch((err: Error) =>
                    alert(`WAV Download failed: ${err.message}`),
                  )
                }
                className="px-3 h-8 rounded-full bg-surface-container-low text-on-surface text-[11px] font-semibold hover:bg-surface-container transition-colors"
              >
                WAV
              </button>
            </>
          )}
          <button
            title="Delete job + audio"
            onClick={() => {
              if (job.status === 'running' || job.status === 'paused') {
                if (
                  !confirm(
                    'Cancel and delete this job? Any audio generated so far will be removed.',
                  )
                ) {
                  return;
                }
              }
              deleteTtsJob(job.id).catch(() => {});
            }}
            className="ml-auto w-8 h-8 rounded-full bg-surface-container-high flex items-center justify-center hover:bg-error-container transition-colors"
          >
            <Icon name="delete_outline" className="text-[16px]" />
          </button>
        </div>
      </div>
      {(job.status === 'running' || job.status === 'paused' || job.status === 'done') && (
        <div className="mt-3 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${job.status === 'done' ? 'bg-primary' : 'bg-secondary'}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      {job.failedCount > 0 && (
        <div className="mt-2 flex items-center gap-2 flex-wrap text-xs font-label text-error">
          <span>{job.failedCount} audio section{job.failedCount === 1 ? '' : 's'} failed.</span>
          {job.serverDownload && (job.status === 'done' || job.status === 'error') && (
            <button type="button" className="font-semibold underline underline-offset-2"
              onClick={() => resumeTtsJob(job.id).catch((err: Error) => alert(err.message))}>
              Retry failed sections
            </button>
          )}
        </div>
      )}
    </div>
  );
};
