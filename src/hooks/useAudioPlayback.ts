/**
 * src/hooks/useAudioPlayback.ts — Sentence-level Web Audio playback, bounded
 * audio/decoded-buffer caches, prefetching, race-safe voice switching,
 * MediaSession lock-screen controls, and listening-time tracking.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TTSEngine,
  normalizeVoiceId,
  type ModelStatus,
  type ProgressEvent as TtsProgressEvent,
  type TTSBackendMode,
} from '../tts';
import { WebAudioPlayer, type PlayHandle } from '../player';
import { VOICES, type Document, type Settings } from '../types';

const PRELOAD_AHEAD_COUNT = 3;
const AUDIO_CACHE_MAX = 32;
const DECODED_CACHE_MAX = 12;

interface UseAudioPlaybackOptions {
  activeDoc: Document | null;
  activeDocId: string | null;
  settings: Settings;
  onProgress: (docId: string, sentenceIndex: number) => void;
  onListenedSeconds?: (seconds: number) => void;
}

export function useAudioPlayback({
  activeDoc,
  activeDocId,
  settings,
  onProgress,
  onListenedSeconds,
}: UseAudioPlaybackOptions) {
  const [modelStatus, setModelStatus] = useState<ModelStatus>('idle');
  const [modelProgress, setModelProgress] = useState<TtsProgressEvent | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);

  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [loading, setLoading] = useState(false);

  const playerRef = useRef<WebAudioPlayer | null>(null);
  const currentHandleRef = useRef<PlayHandle | null>(null);
  const isPlayingRef = useRef(false);
  const voiceRef = useRef(settings.voice);
  const speedRef = useRef(settings.speed);
  const prevSpeedRef = useRef(settings.speed);
  const currentIndexRef = useRef(currentIndex);
  currentIndexRef.current = currentIndex;
  const speedDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeGenerationId = useRef(0);
  const resumeAfterVoiceChangeRef = useRef(false);

  const audioCacheRef = useRef<Map<string, Blob | null>>(new Map());
  const inflightRef = useRef<Map<string, Promise<Blob | null>>>(new Map());
  const decodedCacheRef = useRef<Map<string, AudioBuffer>>(new Map());

  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const onListenedSecondsRef = useRef(onListenedSeconds);
  onListenedSecondsRef.current = onListenedSeconds;

  const getPlayer = useCallback(() => {
    if (!playerRef.current) playerRef.current = new WebAudioPlayer();
    return playerRef.current;
  }, []);

  const unlockPlayer = useCallback(() => {
    getPlayer().unlock();
  }, [getPlayer]);

  const clearCaches = useCallback(() => {
    audioCacheRef.current.clear();
    inflightRef.current.clear();
    decodedCacheRef.current.clear();
  }, []);

  const resetModelState = useCallback(() => {
    setModelStatus('idle');
    setModelProgress(null);
    setModelError(null);
  }, []);

  const loadVoice = useCallback((voiceId: string, backendMode?: TTSBackendMode) => {
    const engine = TTSEngine.getInstance();
    if (backendMode !== undefined) engine.setMode(backendMode);
    setModelError(null);
    return engine
      .loadVoice(
        normalizeVoiceId(voiceId),
        (p) => setModelProgress(p),
        (s) => {
          setModelStatus(s);
          if (s === 'ready') setModelProgress(null);
        },
      )
      .catch((err: Error) => {
        setModelError(err.message);
        setModelStatus('error');
      });
  }, []);

  const ensureVoiceReady = useCallback(async () => {
    const engine = TTSEngine.getInstance();
    if (
      engine.getStatus() === 'ready' &&
      engine.getCurrentVoiceId() === normalizeVoiceId(settings.voice)
    ) {
      return;
    }
    await loadVoice(settings.voice, settings.ttsBackend);
  }, [settings.voice, settings.ttsBackend, loadVoice]);

  const haltPlayback = useCallback(() => {
    activeGenerationId.current += 1;
    isPlayingRef.current = false;
    setIsPlaying(false);
    setLoading(false);
    currentHandleRef.current?.stop();
    currentHandleRef.current = null;
    playerRef.current?.stopAll();
  }, []);

  // Clear sentence caches on voice change.
  useEffect(() => {
    if (voiceRef.current !== settings.voice) {
      voiceRef.current = settings.voice;
      clearCaches();
    }
  }, [settings.voice, clearCaches]);

  // Drop sentence audio caches when switching documents to keep RAM bounded.
  useEffect(() => {
    clearCaches();
  }, [activeDocId, clearCaches]);

  const mediaMetaRef = useRef({
    name: activeDoc?.name,
    thumbnail: activeDoc?.thumbnail,
    voice: settings.voice,
    playing: isPlaying,
  });
  mediaMetaRef.current = {
    name: activeDoc?.name,
    thumbnail: activeDoc?.thumbnail,
    voice: settings.voice,
    playing: isPlaying,
  };

  const applyMediaSessionMetadata = useCallback(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const { name, thumbnail, voice, playing } = mediaMetaRef.current;
    if (typeof MediaMetadata !== 'undefined') {
      ms.metadata = new MediaMetadata({
        title: name?.replace(/\.(pdf|epub)$/i, '') ?? 'Auditory Architect',
        artist: VOICES.find((v) => v.id === voice)?.name ?? 'Kokoro',
        album: 'Auditory Architect',
        artwork: thumbnail
          ? [{ src: thumbnail, sizes: '256x256', type: 'image/jpeg' }]
          : undefined,
      });
    }
    ms.playbackState = playing ? 'playing' : 'paused';
  }, []);

  // Keep MediaSession metadata synced for lock-screen & Bluetooth controls.
  useEffect(() => {
    applyMediaSessionMetadata();
  }, [applyMediaSessionMetadata, activeDoc?.name, activeDoc?.thumbnail, settings.voice, isPlaying]);

  const cacheKey = useCallback(
    (docId: string, idx: number) =>
      `${voiceRef.current}|${speedRef.current.toFixed(2)}|${docId}:${idx}`,
    [],
  );

  const fetchAudioBlob = useCallback(async (text: string): Promise<Blob | null> => {
    try {
      return await TTSEngine.getInstance().generate(text, undefined, speedRef.current);
    } catch (err) {
      console.warn('[TTS] generate error:', err);
      return null;
    }
  }, []);

  const cacheAudioBlob = useCallback((key: string, blob: Blob) => {
    audioCacheRef.current.set(key, blob);
    while (audioCacheRef.current.size > AUDIO_CACHE_MAX) {
      const oldest = audioCacheRef.current.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      audioCacheRef.current.delete(oldest);
    }
  }, []);

  const getDecodedBuffer = useCallback(
    async (key: string, blob: Blob): Promise<AudioBuffer | null> => {
      const cached = decodedCacheRef.current.get(key);
      if (cached) {
        decodedCacheRef.current.delete(key);
        decodedCacheRef.current.set(key, cached);
        return cached;
      }
      try {
        const buffer = await getPlayer().decode(blob);
        if (decodedCacheRef.current.size >= DECODED_CACHE_MAX) {
          const firstKey = decodedCacheRef.current.keys().next().value;
          if (firstKey) decodedCacheRef.current.delete(firstKey);
        }
        decodedCacheRef.current.set(key, buffer);
        return buffer;
      } catch (err) {
        console.warn('[Player] decode failed:', err);
        return null;
      }
    },
    [getPlayer],
  );

  const getOrFetchAudioBlob = useCallback(
    (key: string, text: string, genId: number): Promise<Blob | null> => {
      const cached = audioCacheRef.current.get(key);
      if (cached) return Promise.resolve(cached);

      const inflight = inflightRef.current.get(key);
      if (inflight) return inflight;

      const promise = fetchAudioBlob(text)
        .then((blob) => {
          if (activeGenerationId.current === genId && blob) {
            cacheAudioBlob(key, blob);
          }
          return blob;
        })
        .finally(() => {
          if (inflightRef.current.get(key) === promise) {
            inflightRef.current.delete(key);
          }
        });

      inflightRef.current.set(key, promise);
      return promise;
    },
    [fetchAudioBlob, cacheAudioBlob],
  );

  const preloadSentences = useCallback(
    (docId: string, startIndex: number, chunks: string[]) => {
      const prefetchGenId = activeGenerationId.current;
      for (let i = startIndex; i <= startIndex + PRELOAD_AHEAD_COUNT && i < chunks.length; i++) {
        const k = cacheKey(docId, i);
        if (audioCacheRef.current.get(k) || inflightRef.current.has(k)) continue;
        const isImmediateNext = i === startIndex;
        void getOrFetchAudioBlob(k, chunks[i], prefetchGenId).then((blob) => {
          if (isImmediateNext && blob && activeGenerationId.current === prefetchGenId) {
            // Eagerly decode sentence N+1 while sentence N plays for 0ms gap.
            void getDecodedBuffer(k, blob);
          }
        });
      }
    },
    [cacheKey, getOrFetchAudioBlob, getDecodedBuffer],
  );

  const playSentence = useCallback(
    async (docId: string, chunks: string[], index: number, genId: number) => {
      if (index >= chunks.length) {
        haltPlayback();
        return;
      }
      setCurrentIndex(index);
      setLoading(true);

      const key = cacheKey(docId, index);
      const blob = await getOrFetchAudioBlob(key, chunks[index], genId);
      if (genId !== activeGenerationId.current) return;
      if (!blob) {
        haltPlayback();
        return;
      }

      const buffer = await getDecodedBuffer(key, blob);
      if (genId !== activeGenerationId.current) return;
      if (!buffer) {
        haltPlayback();
        return;
      }

      currentHandleRef.current?.stop();

      const handle = await getPlayer().play(buffer, () => {
        if (genId === activeGenerationId.current && isPlayingRef.current) {
          onListenedSecondsRef.current?.(buffer.duration);
          void playSentence(docId, chunks, index + 1, genId);
        }
      });
      currentHandleRef.current = handle;
      setLoading(false);
      preloadSentences(docId, index + 1, chunks);
      onProgressRef.current(docId, index);
    },
    [cacheKey, haltPlayback, getOrFetchAudioBlob, getDecodedBuffer, getPlayer, preloadSentences],
  );

  const playDocumentFromIndex = useCallback(
    (docId: string, chunks: string[], index: number) => {
      getPlayer().unlock();
      haltPlayback();
      const genId = (activeGenerationId.current += 1);
      isPlayingRef.current = true;
      setIsPlaying(true);
      ensureVoiceReady().then(() => {
        if (activeGenerationId.current !== genId) return;
        void playSentence(docId, chunks, index, genId);
      });
    },
    [getPlayer, haltPlayback, ensureVoiceReady, playSentence],
  );

  const playFromIndex = useCallback(
    (index: number) => {
      if (!activeDoc) return;
      playDocumentFromIndex(activeDoc.id, activeDoc.textChunks, index);
    },
    [activeDoc, playDocumentFromIndex],
  );
  const playFromIndexRef = useRef(playFromIndex);
  playFromIndexRef.current = playFromIndex;

  // Debounce speed changes (150ms) so dragging a slider re-synthesizes cleanly
  // without flooding Kokoro; guard against non-speed re-renders/advances.
  useEffect(() => {
    if (prevSpeedRef.current === settings.speed) return;
    prevSpeedRef.current = settings.speed;
    speedRef.current = settings.speed;
    if (speedDebounceRef.current) clearTimeout(speedDebounceRef.current);
    speedDebounceRef.current = setTimeout(() => {
      speedDebounceRef.current = null;
      clearCaches();
      if (isPlayingRef.current) {
        playFromIndexRef.current(currentIndexRef.current);
      }
    }, 150);
  }, [settings.speed, clearCaches]);

  useEffect(() => {
    return () => {
      if (speedDebounceRef.current) clearTimeout(speedDebounceRef.current);
    };
  }, []);

  const togglePlayPause = useCallback(() => {
    if (!activeDoc) return;
    getPlayer().unlock();
    if (isPlayingRef.current) haltPlayback();
    else playFromIndex(currentIndex);
  }, [activeDoc, getPlayer, haltPlayback, playFromIndex, currentIndex]);

  const stepBy = useCallback(
    (delta: number) => {
      if (!activeDoc) return;
      const next = Math.max(0, Math.min(activeDoc.totalSentences - 1, currentIndex + delta));
      if (isPlayingRef.current) playFromIndex(next);
      else setCurrentIndex(next);
    },
    [activeDoc, currentIndex, playFromIndex],
  );

  const seekTo = useCallback(
    (index: number) => {
      setCurrentIndex(index);
      if (isPlayingRef.current) playFromIndex(index);
    },
    [playFromIndex],
  );

  const armResumeAfterVoiceChange = useCallback(() => {
    resumeAfterVoiceChangeRef.current = true;
  }, []);

  // Resume playback with the newly selected voice once settings.voice commits.
  useEffect(() => {
    if (!resumeAfterVoiceChangeRef.current) return;
    resumeAfterVoiceChangeRef.current = false;
    playFromIndex(currentIndex);
  }, [settings.voice, playFromIndex, currentIndex]);

  const togglePlayPauseRef = useRef(togglePlayPause);
  togglePlayPauseRef.current = togglePlayPause;
  const stepByRef = useRef(stepBy);
  stepByRef.current = stepBy;

  const registerMediaSessionHandlers = useCallback(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeSet = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch { /* unsupported action */ }
    };
    safeSet('play', () => togglePlayPauseRef.current());
    safeSet('pause', () => togglePlayPauseRef.current());
    safeSet('previoustrack', () => stepByRef.current(-1));
    safeSet('nexttrack', () => stepByRef.current(1));
    safeSet('seekbackward', () => stepByRef.current(-1));
    safeSet('seekforward', () => stepByRef.current(1));
    safeSet('seekto', null);
  }, []);

  const restoreMediaSession = useCallback(() => {
    applyMediaSessionMetadata();
    registerMediaSessionHandlers();
  }, [applyMediaSessionMetadata, registerMediaSessionHandlers]);

  // Wire MediaSession lock-screen / hardware transport handlers.
  useEffect(() => {
    registerMediaSessionHandlers();
    return () => {
      if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
      const ms = navigator.mediaSession;
      const safeClear = (action: MediaSessionAction) => {
        try {
          ms.setActionHandler(action, null);
        } catch { /* unsupported action */ }
      };
      safeClear('play');
      safeClear('pause');
      safeClear('previoustrack');
      safeClear('nexttrack');
      safeClear('seekbackward');
      safeClear('seekforward');
    };
  }, [registerMediaSessionHandlers]);

  return {
    modelStatus,
    modelProgress,
    modelError,
    currentIndex,
    setCurrentIndex,
    isPlaying,
    isPlayingRef,
    loading,
    unlockPlayer,
    clearCaches,
    resetModelState,
    loadVoice,
    ensureVoiceReady,
    haltPlayback,
    playFromIndex,
    playDocumentFromIndex,
    togglePlayPause,
    stepBy,
    seekTo,
    armResumeAfterVoiceChange,
    restoreMediaSession,
  };
}
