/**
 * src/hooks/useAudioPlayback.ts — Sentence-level Web Audio playback, bounded
 * audio/decoded-buffer caches, prefetching, race-safe voice switching,
 * MediaSession lock-screen controls, and listening-time tracking.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  TTSEngine,
  normalizeVoiceId,
  type ModelStatus,
  type ProgressEvent as TtsProgressEvent,
  type TTSBackendMode,
} from '../tts';
import { WebAudioPlayer } from '../player';
import { queueNarration, type PlaybackPosition } from '../playbackQueue';
import { buildPronouncer } from '../narration';
import { VOICES, type Document, type Settings } from '../types';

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
  const queueRef = useRef<ReturnType<typeof queueNarration> | null>(null);
  const pausedRef = useRef<PlaybackPosition | undefined>();
  const pronounce = useMemo(() => buildPronouncer(settings.pronunciations), [settings.pronunciations]);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const isPlayingRef = useRef(false);
  const prevSpeedRef = useRef(settings.speed);
  const currentIndexRef = useRef(currentIndex);
  currentIndexRef.current = currentIndex;
  const speedDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeGenerationId = useRef(0);
  const resumeAfterVoiceChangeRef = useRef(false);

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
    pausedRef.current = undefined;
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
    if (speedDebounceRef.current) {
      clearTimeout(speedDebounceRef.current);
      speedDebounceRef.current = null;
    }
    activeGenerationId.current += 1;
    isPlayingRef.current = false;
    setIsPlaying(false);
    setLoading(false);
    queueRef.current?.stop();
    queueRef.current = null;
    pausedRef.current = undefined;
    setPlaybackError(null);
  }, []);

  useEffect(() => {
    clearCaches();
  }, [activeDocId, settings.voice, pronounce, clearCaches]);

  useEffect(() => () => {
    activeGenerationId.current++;
    queueRef.current?.stop();
  }, []);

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

  const playDocumentFromIndex = useCallback(
    (docId: string, chunks: string[], index: number, resume?: PlaybackPosition) => {
      const player = getPlayer();
      player.unlock();
      haltPlayback();
      if (index < 0 || index >= chunks.length) return;
      const genId = activeGenerationId.current;
      isPlayingRef.current = true;
      setIsPlaying(true);
      setLoading(true);
      setCurrentIndex(index);
      void ensureVoiceReady().then(() => {
        if (activeGenerationId.current !== genId) return;
        const engine = TTSEngine.getInstance();
        if (engine.getStatus() !== 'ready') {
          haltPlayback();
          return;
        }
        const inflight = new Map<string, Promise<AudioBuffer>>();
        let highlighted = -1;
        queueRef.current = queueNarration({
          player, chunks, pronounce,
          start: resume ?? { index, part: 0, offset: 0 },
          parallel: engine.isServerBacked(),
          load: async (text, signal) => {
            const key = JSON.stringify([settings.voice, settings.speed, text]);
            const cache = decodedCacheRef.current;
            const cached = cache.get(key);
            if (cached) {
              cache.delete(key);
              cache.set(key, cached);
              return cached;
            }
            const loading = inflight.get(key);
            if (loading) return loading;
            const request = engine.generate(text, settings.voice, settings.speed, signal)
              .then(blob => player.decode(blob))
              .then(buffer => {
                if (!signal.aborted) {
                  if (cache.size >= DECODED_CACHE_MAX) cache.delete(cache.keys().next().value!);
                  cache.set(key, buffer);
                }
                return buffer;
              })
              .finally(() => inflight.delete(key));
            inflight.set(key, request);
            return request;
          },
          onStart: i => {
            setLoading(false);
            if (highlighted === i) return;
            highlighted = i;
            setCurrentIndex(i);
            onProgressRef.current(docId, i);
          },
          onWaiting: () => setLoading(true),
          onListened: seconds => onListenedSecondsRef.current?.(seconds),
          onError: (error, position) => {
            haltPlayback();
            pausedRef.current = position;
            setCurrentIndex(position.index);
            setPlaybackError(error instanceof Error ? error.message : 'Could not play this sentence.');
          },
          onEnd: haltPlayback,
        });
      });
    },
    [getPlayer, haltPlayback, ensureVoiceReady, pronounce, settings.speed, settings.voice],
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
    pausedRef.current = undefined;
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
    if (isPlayingRef.current) {
      const position = queueRef.current?.stop();
      queueRef.current = null;
      haltPlayback();
      pausedRef.current = position;
      if (position) setCurrentIndex(position.index);
    } else {
      const paused = pausedRef.current;
      playDocumentFromIndex(activeDoc.id, activeDoc.textChunks, currentIndex,
        paused?.index === currentIndex ? paused : undefined);
    }
  }, [activeDoc, getPlayer, haltPlayback, playDocumentFromIndex, currentIndex]);

  const stepBy = useCallback(
    (delta: number) => {
      if (!activeDoc) return;
      const next = Math.max(0, Math.min(activeDoc.totalSentences - 1, currentIndex + delta));
      if (isPlayingRef.current) playFromIndex(next);
      else { pausedRef.current = undefined; setCurrentIndex(next); }
    },
    [activeDoc, currentIndex, playFromIndex],
  );

  const seekTo = useCallback(
    (index: number) => {
      pausedRef.current = undefined;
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
    safeSet('play', () => { if (!isPlayingRef.current) togglePlayPauseRef.current(); });
    safeSet('pause', () => { if (isPlayingRef.current) togglePlayPauseRef.current(); });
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
    playbackError,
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
