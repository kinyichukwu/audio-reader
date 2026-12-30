import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiUrl, isJsonResponse } from '../api';
import { assembleWav, type JobRecord } from '../jobs';
import { VOICES } from '../types';
import { Icon } from './Icon';

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

type SleepMode = 'off' | 15 | 30 | 45 | 'chapter' | 'end';
interface AudioChapter { title: string; startMs: number; endMs: number }

const SLEEP_OPTIONS: Array<{ value: SleepMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 15, label: '15m' },
  { value: 30, label: '30m' },
  { value: 45, label: '45m' },
  { value: 'chapter', label: 'End of chapter' },
  { value: 'end', label: 'End of track' },
];

interface SavedAudiobookPosition {
  currentTime: number;
  duration: number;
  playbackRate: number;
  updatedAt: number;
}

interface PitchPreservingAudioElement extends HTMLAudioElement {
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
}

function applyPitchPreservedSpeed(audio: HTMLAudioElement, speed: number): void {
  const el = audio as PitchPreservingAudioElement;
  el.preservesPitch = true;
  el.webkitPreservesPitch = true;
  el.mozPreservesPitch = true;
  el.playbackRate = speed;
}

function storageKeyForJob(job: JobRecord): string {
  return `aa-audiobook-pos:${job.serverJobId || job.id}`;
}

function readSavedPosition(key: string): SavedAudiobookPosition | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Partial<SavedAudiobookPosition>;
    if (typeof obj.currentTime !== 'number' || !Number.isFinite(obj.currentTime)) return null;
    return {
      currentTime: Math.max(0, obj.currentTime),
      duration: typeof obj.duration === 'number' && Number.isFinite(obj.duration) ? Math.max(0, obj.duration) : 0,
      playbackRate:
        typeof obj.playbackRate === 'number' && Number.isFinite(obj.playbackRate) && obj.playbackRate > 0
          ? obj.playbackRate
          : 1,
      updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writeSavedPosition(key: string, pos: SavedAudiobookPosition): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(pos));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const AudiobookPlayer: React.FC<{
  job: JobRecord;
  onClose: () => void;
}> = ({ job, onClose }) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const posKey = useMemo(() => storageKeyForJob(job), [job]);
  const lastThrottleSaveRef = useRef(0);
  const restoredForSrcRef = useRef<string | null>(null);

  const isServerSource = job.serverDownload !== false && Boolean(job.serverJobId);

  const [serverFormat, setServerFormat] = useState<'mp3' | 'wav' | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [loadingSource, setLoadingSource] = useState<boolean>(true);
  const [sourceError, setSourceError] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(() => job.audioSeconds ?? 0);
  const [playbackRate, setPlaybackRate] = useState<number>(() => {
    const saved = readSavedPosition(storageKeyForJob(job));
    return saved?.playbackRate ?? 1;
  });

  const [sleepMode, setSleepMode] = useState<SleepMode>('off');
  const [chapters, setChapters] = useState<AudioChapter[]>([]);
  const chapterIndex = useMemo(() => {
    const next = chapters.findIndex(c => c.startMs > currentTime * 1000);
    return Math.max(0, (next === -1 ? chapters.length : next) - 1);
  }, [chapters, currentTime]);
  const sleepAt = useRef<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number>(0);

  const cleanTitle = useMemo(
    () => (job.title || job.pdfName || 'Audiobook').replace(/\.(pdf|epub)$/i, ''),
    [job.title, job.pdfName],
  );

  // Save current position helper
  const persistPosition = useCallback(
    (overrideTime?: number, overrideRate?: number) => {
      const audio = audioRef.current;
      const t = overrideTime ?? audio?.currentTime ?? currentTime;
      const d = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
      const r = overrideRate ?? playbackRate;
      if (!Number.isFinite(t)) return;
      writeSavedPosition(posKey, {
        currentTime: Math.max(0, t),
        duration: Math.max(0, d),
        playbackRate: r,
        updatedAt: Date.now(),
      });
    },
    [posKey, currentTime, duration, playbackRate],
  );

  // Resolve audio source (Server streaming vs IDB WAV assembly)
  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;

    setSourceError(null);
    setLoadingSource(true);
    setIsPlaying(false);
    restoredForSrcRef.current = null;

    if (isServerSource) {
      setObjectUrl(null);
      setServerFormat(null);
      fetch(apiUrl('/api/health'))
        .then(async (res) => {
          if (!active) return;
          if (isJsonResponse(res)) {
            const caps = (await res.json()) as { ffmpeg?: boolean };
            setServerFormat(caps.ffmpeg === false ? 'wav' : 'mp3');
          } else {
            setServerFormat('mp3');
          }
        })
        .catch(() => {
          if (active) setServerFormat('mp3');
        })
        .finally(() => {
          if (active) setLoadingSource(false);
        });
    } else {
      setServerFormat(null);
      assembleWav(job.id)
        .then((blob) => {
          if (!active) return;
          createdUrl = URL.createObjectURL(blob);
          setObjectUrl(createdUrl);
          setLoadingSource(false);
        })
        .catch((err: unknown) => {
          if (!active) return;
          setSourceError(err instanceof Error ? err.message : 'Failed to assemble audio from storage.');
          setLoadingSource(false);
        });
    }

    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [isServerSource, job.id, job.serverJobId]);

  const audioSrc = useMemo(() => {
    if (isServerSource) {
      if (!serverFormat) return undefined;
      return apiUrl(
        `/api/jobs/${encodeURIComponent(job.serverJobId)}/download?format=${serverFormat}&inline=1`,
      );
    }
    return objectUrl ?? undefined;
  }, [isServerSource, serverFormat, job.serverJobId, objectUrl]);

  // Apply pitch-preserved speed whenever audio element or playbackRate changes
  useEffect(() => {
    const audio = audioRef.current;
    if (audio) {
      applyPitchPreservedSpeed(audio, playbackRate);
    }
  }, [playbackRate, audioSrc]);

  // Save position on unmount
  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      if (audio && Number.isFinite(audio.currentTime)) {
        const d = Number.isFinite(audio.duration) ? audio.duration : 0;
        writeSavedPosition(posKey, {
          currentTime: Math.max(0, audio.currentTime),
          duration: Math.max(0, d),
          playbackRate: audio.playbackRate || 1,
          updatedAt: Date.now(),
        });
      }
    };
  }, [posKey]);

  const handleClose = useCallback(() => {
    persistPosition();
    const audio = audioRef.current;
    if (audio && !audio.paused) {
      audio.pause();
    }
    onClose();
  }, [persistPosition, onClose]);

  // Escape key closes player
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleClose]);

  // Sleep timer 1-second countdown
  useEffect(() => {
    if (typeof sleepMode !== 'number') return;

    const timer = window.setInterval(() => {
      setSleepRemainingSec((prev) => {
        if (prev <= 1) {
          const audio = audioRef.current;
          if (audio && !audio.paused) {
            audio.pause();
          }
          setSleepMode('off');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [sleepMode]);

  const handleSleepSelect = (mode: SleepMode) => {
    sleepAt.current = mode === 'chapter' ? chapters[chapterIndex].endMs / 1000 : null;
    setSleepMode(mode);
    if (typeof mode === 'number') {
      setSleepRemainingSec(mode * 60);
    } else {
      setSleepRemainingSec(0);
    }
  };

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !audioSrc) return;
    if (audio.paused) {
      void audio.play().catch((err: unknown) => {
        setSourceError(err instanceof Error ? err.message : 'Playback could not start.');
      });
    } else {
      audio.pause();
    }
  }, [audioSrc]);

  const skipBy = useCallback(
    (deltaSec: number) => {
      const audio = audioRef.current;
      if (!audio) return;
      const maxDur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
      const next = Math.max(0, Math.min(maxDur || Infinity, audio.currentTime + deltaSec));
      audio.currentTime = next;
      setCurrentTime(next);
      persistPosition(next);
    },
    [duration, persistPosition],
  );

  const handleSpeedChange = (speed: number) => {
    setPlaybackRate(speed);
    const audio = audioRef.current;
    if (audio) {
      applyPitchPreservedSpeed(audio, speed);
    }
    persistPosition(undefined, speed);
  };

  // MediaSession metadata & action handlers
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    if (typeof MediaMetadata !== 'undefined') {
      ms.metadata = new MediaMetadata({
        title: cleanTitle,
        artist: 'Auditory Architect',
        album: job.engine === 'fast' ? 'Fast Audiobook' : `Kokoro (${job.voice})`,
      });
    }

    const trySetHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Unsupported MediaSession action in this browser
      }
    };

    trySetHandler('play', () => {
      const audio = audioRef.current;
      if (audio) void audio.play().catch(() => {});
    });
    trySetHandler('pause', () => {
      const audio = audioRef.current;
      if (audio) audio.pause();
    });
    trySetHandler('seekbackward', (details) => {
      skipBy(-(details.seekOffset ?? 15));
    });
    trySetHandler('seekforward', (details) => {
      skipBy(details.seekOffset ?? 15);
    });
    trySetHandler('seekto', (details) => {
      const audio = audioRef.current;
      if (audio && typeof details.seekTime === 'number') {
        audio.currentTime = Math.max(0, details.seekTime);
        setCurrentTime(audio.currentTime);
        persistPosition(audio.currentTime);
      }
    });

    return () => {
      trySetHandler('play', null);
      trySetHandler('pause', null);
      trySetHandler('seekbackward', null);
      trySetHandler('seekforward', null);
      trySetHandler('seekto', null);
      try {
        ms.metadata = null;
      } catch {
        // Ignore if MediaSession metadata cannot be cleared
      }
    };
  }, [cleanTitle, job.engine, job.voice, skipBy, persistPosition]);

  const handleLoadedMetadata = () => {
    const audio = audioRef.current;
    if (!audio) return;
    const realDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
    setDuration(realDuration);

    if (audioSrc && restoredForSrcRef.current !== audioSrc) {
      restoredForSrcRef.current = audioSrc;
      if (isServerSource) {
        // MP3 slice padding is known only after the stream is assembled.
        void fetch(apiUrl(`/api/jobs/${job.serverJobId}`))
          .then(res => isJsonResponse(res) ? res.json() : null)
          .then(detail => {
            if (!detail || restoredForSrcRef.current !== audioSrc) return;
            const timeline = serverFormat === 'mp3' ? detail.mp3Chapters ?? detail.chapters : detail.chapters;
            setChapters(Array.isArray(timeline) ? timeline : []);
          })
          .catch(() => { /* Playback works without a timeline on older servers. */ });
      }
      const saved = readSavedPosition(posKey);
      if (saved) {
        if (saved.playbackRate > 0) {
          setPlaybackRate(saved.playbackRate);
          applyPitchPreservedSpeed(audio, saved.playbackRate);
        }
        if (saved.currentTime > 0 && (realDuration <= 0 || saved.currentTime < realDuration - 0.5)) {
          audio.currentTime = saved.currentTime;
          setCurrentTime(saved.currentTime);
        }
      } else {
        applyPitchPreservedSpeed(audio, playbackRate);
      }
    }
  };

  const handleTimeUpdate = () => {
    const audio = audioRef.current;
    if (!audio) return;
    const t = audio.currentTime;
    if (sleepAt.current !== null && t >= sleepAt.current) {
      const end = sleepAt.current;
      sleepAt.current = null;
      audio.pause();
      audio.currentTime = end;
      setSleepMode('off');
      setCurrentTime(end);
      persistPosition(end);
      return;
    }
    setCurrentTime(t);
    if (Number.isFinite(audio.duration) && audio.duration > 0 && audio.duration !== duration) {
      setDuration(audio.duration);
    }
    const now = Date.now();
    if (now - lastThrottleSaveRef.current >= 2000) {
      lastThrottleSaveRef.current = now;
      persistPosition(t);
    }
  };

  const handleAudioError = () => {
    if (isServerSource && serverFormat === 'mp3') {
      // Fallback to WAV if MP3 transcoding failed or ffmpeg is missing
      setServerFormat('wav');
      setSourceError(null);
      return;
    }
    setIsPlaying(false);
    setSourceError('Unable to load audiobook stream. Make sure the server is running or retry.');
  };

  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const remaining = Math.max(0, safeDuration - currentTime);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center p-0 md:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Audiobook player for ${cleanTitle}`}
    >
      <div
        className="fixed inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={handleClose}
        aria-hidden="true"
      />

      <div className="relative z-10 w-full max-h-[95dvh] overflow-y-auto md:max-w-lg bg-surface-container-lowest text-on-surface rounded-t-3xl md:rounded-3xl p-6 shadow-2xl border border-outline-variant/25 pb-[calc(1.5rem+var(--safe-bottom))]">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {job.cover ? (
              <img src={job.cover} alt="" className="w-12 h-16 rounded-lg object-cover shadow-ambient shrink-0" />
            ) : (
              <div className="w-11 h-11 rounded-2xl bg-secondary-container text-on-secondary-container flex items-center justify-center shrink-0">
                <Icon name="headphones" className="text-[22px]" />
              </div>
            )}
            <div className="min-w-0">
              <div className="text-[10px] tracking-widest uppercase font-label text-secondary font-semibold">
                Audiobook Player
              </div>
              <h2 className="font-headline font-bold text-base md:text-lg truncate">
                {cleanTitle}
              </h2>
              <div className="text-[11px] font-label text-on-surface-variant flex items-center gap-2">
                <span>{job.engine === 'fast' ? 'Fast Engine' : `Kokoro · ${VOICES.find(v => v.id === job.voice)?.name ?? job.voice}`}</span>
                {isServerSource && serverFormat && (
                  <span className="uppercase px-1.5 py-0.5 rounded bg-surface-container text-[10px]">
                    {serverFormat}
                  </span>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close audiobook player"
            className="w-9 h-9 rounded-full bg-surface-container-low hover:bg-surface-container flex items-center justify-center text-on-surface-variant transition-colors shrink-0"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        <audio
          ref={audioRef}
          src={audioSrc}
          preload="metadata"
          onLoadedMetadata={handleLoadedMetadata}
          onTimeUpdate={handleTimeUpdate}
          onPlay={() => setIsPlaying(true)}
          onPause={() => {
            setIsPlaying(false);
            persistPosition();
          }}
          onSeeked={() => persistPosition()}
          onEnded={() => {
            setIsPlaying(false);
            persistPosition(0);
            if (sleepMode === 'end' || sleepMode === 'chapter') {
              sleepAt.current = null;
              setSleepMode('off');
              setSleepRemainingSec(0);
            }
          }}
          onError={handleAudioError}
        />

        {sourceError && (
          <div className="mt-4 rounded-xl bg-error-container/40 text-on-error-container px-4 py-3 text-xs font-label flex items-center justify-between gap-2">
            <span>{sourceError}</span>
            <button
              type="button"
              onClick={() => {
                setSourceError(null);
                if (isServerSource) setServerFormat('mp3');
              }}
              className="px-3 py-1 rounded-full bg-surface-container-lowest text-on-surface font-semibold shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {chapters.length > 1 && (
          <select
            aria-label="Go to chapter"
            value={chapterIndex}
            className="mt-5 w-full rounded-xl bg-surface-container-low px-3 py-3 text-sm font-label font-medium text-on-surface"
            onChange={event => {
              const chapter = chapters[Number(event.target.value)];
              const audio = audioRef.current;
              if (!audio || !chapter) return;
              if (sleepMode === 'chapter') sleepAt.current = chapter.endMs / 1000;
              audio.currentTime = chapter.startMs / 1000;
              setCurrentTime(audio.currentTime);
              persistPosition(audio.currentTime);
            }}
          >
            {chapters.map((chapter, index) => (
              <option key={index} value={index}>{formatAudioTime(chapter.startMs / 1000)} · {chapter.title}</option>
            ))}
          </select>
        )}

        {/* Scrubber & Time */}
        <div className="mt-6">
          <input
            type="range"
            aria-label="Seek audiobook position"
            className="scrubber w-full"
            min={0}
            max={Math.max(1, safeDuration)}
            step={0.5}
            value={Math.min(currentTime, Math.max(1, safeDuration))}
            disabled={loadingSource || !audioSrc}
            onChange={(e) => {
              const next = parseFloat(e.target.value);
              setCurrentTime(next);
              const audio = audioRef.current;
              if (audio) {
                audio.currentTime = next;
              }
            }}
          />
          <div className="mt-2 flex items-center justify-between text-xs font-label text-on-surface-variant tabular-nums">
            <span>{formatAudioTime(currentTime)}</span>
            <span>-{formatAudioTime(remaining)}</span>
          </div>
        </div>

        {/* Transport Controls */}
        <div className="mt-5 flex items-center justify-center gap-5">
          <button
            type="button"
            onClick={() => skipBy(-15)}
            disabled={loadingSource || !audioSrc}
            aria-label="Skip backward 15 seconds"
            className="h-11 px-3.5 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface flex items-center gap-1 font-label text-xs font-semibold transition-colors disabled:opacity-40"
          >
            <Icon name="replay_10" className="text-[20px]" />
            <span>-15s</span>
          </button>

          <button
            type="button"
            onClick={togglePlay}
            disabled={loadingSource || !audioSrc}
            aria-label={isPlaying ? 'Pause audiobook' : 'Play audiobook'}
            className="w-16 h-16 rounded-full bg-secondary text-on-secondary flex items-center justify-center shadow-ambient hover:scale-95 transition-transform disabled:opacity-50"
          >
            {loadingSource ? (
              <Icon name="hourglass_top" className="text-[26px]" />
            ) : (
              <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[34px]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => skipBy(15)}
            disabled={loadingSource || !audioSrc}
            aria-label="Skip forward 15 seconds"
            className="h-11 px-3.5 rounded-full bg-surface-container-low hover:bg-surface-container text-on-surface flex items-center gap-1 font-label text-xs font-semibold transition-colors disabled:opacity-40"
          >
            <span>+15s</span>
            <Icon name="forward_10" className="text-[20px]" />
          </button>
        </div>

        {/* Speed Presets (Pitch-Preserved) */}
        <div className="mt-6">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
              Playback Speed (Pitch-Preserved)
            </span>
            <span className="text-xs font-label font-semibold text-secondary">
              {playbackRate}x
            </span>
          </div>
          <div className="grid grid-cols-6 gap-1 bg-surface-container-low rounded-full p-1">
            {SPEED_OPTIONS.map((speed) => (
              <button
                key={speed}
                type="button"
                onClick={() => handleSpeedChange(speed)}
                className={`py-1.5 rounded-full font-label text-xs transition-colors ${
                  playbackRate === speed
                    ? 'bg-secondary text-on-secondary font-semibold'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {speed}x
              </button>
            ))}
          </div>
        </div>

        {/* Sleep Timer */}
        <div className="mt-5 pt-4 border-t border-outline-variant/20">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant flex items-center gap-1.5">
              <Icon name="bedtime" className="text-[14px]" />
              Sleep Timer
            </span>
            {typeof sleepMode === 'number' && sleepRemainingSec > 0 && (
              <span className="text-xs font-label font-semibold text-secondary tabular-nums">
                {formatAudioTime(sleepRemainingSec)}
              </span>
            )}
            {sleepMode === 'end' && (
              <span className="text-xs font-label font-semibold text-secondary">
                Stops at end
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {SLEEP_OPTIONS.filter(opt => opt.value !== 'chapter' || chapters.length > 1).map((opt) => {
              const active = sleepMode === opt.value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  onClick={() => handleSleepSelect(opt.value)}
                  className={`px-3 py-1.5 rounded-full font-label text-xs transition-colors ${
                    active
                      ? 'bg-primary text-on-primary font-semibold'
                      : 'bg-surface-container-low text-on-surface-variant hover:bg-surface-container hover:text-on-surface'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
