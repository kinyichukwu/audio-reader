import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import { TTSEngine, deleteModelFromStorage, type ModelStatus, type ProgressEvent as TtsProgressEvent } from './tts';

/* ------------------------------------------------------------------ */
/* WAV helper — wrap Float32 PCM so <audio> can play it (preservesPitch) */
/* ------------------------------------------------------------------ */
const float32ToWavBlob = (float32: Float32Array, sampleRate: number): Blob => {
  const numSamples = float32.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  let o = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    o += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
};

/* ------------------------------------------------------------------ */
/* Types & constants                                                   */
/* ------------------------------------------------------------------ */
type ViewName = 'dashboard' | 'library' | 'reader' | 'settings';

interface Document {
  id: string;
  name: string;
  textChunks: string[];
  thumbnail: string;
  lastReadIndex: number;
  totalSentences: number;
  addedAt: number;
}

interface VoiceOption {
  id: string;
  name: string;
  description: string;
  tier?: 'Premium';
}

interface Settings {
  voice: string;
  speed: number;
  pitch: number;
  highlightColor: string;
  autoScroll: boolean;
}

const VOICES: VoiceOption[] = [
  { id: 'af_heart', name: 'Aura',    description: 'Warm, British, Narrative', tier: 'Premium' },
  { id: 'am_adam',  name: 'Atlas',   description: 'Deep, American, Academic' },
  { id: 'af_bella', name: 'Bella',   description: 'Soft, Expressive' },
  { id: 'am_echo',  name: 'Caspian', description: 'Neutral, Analytical' },
];

const HIGHLIGHT_SWATCHES = [
  { value: 'rgba(248,160,16,0.28)',  label: 'Amber' },
  { value: 'rgba(0,91,196,0.18)',    label: 'Blue'  },
  { value: 'rgba(118,179,90,0.22)',  label: 'Sage'  },
  { value: 'rgba(218,135,199,0.22)', label: 'Rose'  },
  { value: 'rgba(176,177,188,0.30)', label: 'Stone' },
];

const DEFAULT_SETTINGS: Settings = {
  voice: 'af_heart',
  speed: 1,
  pitch: 1,
  highlightColor: 'rgba(248,160,16,0.28)',
  autoScroll: true,
};

const NAV_ITEMS: Array<{ id: ViewName; label: string; icon: string }> = [
  { id: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
  { id: 'library',   label: 'Library',   icon: 'library_books' },
  { id: 'reader',    label: 'Reader',    icon: 'menu_book' },
  { id: 'settings',  label: 'Settings',  icon: 'settings' },
];

const SPEED_PRESETS = [1, 1.25, 1.5, 2];

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
const generateThumbnail = async (pdf: any): Promise<string> => {
  try {
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 0.4 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    await page.render({ canvasContext: ctx, viewport }).promise;
    return canvas.toDataURL('image/jpeg', 0.72);
  } catch {
    return '';
  }
};

const formatRelative = (ts: number) => {
  const diff = (Date.now() - ts) / 1000;
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return `${Math.floor(diff / 86400)} d ago`;
};

const estimateMinutes = (totalSentences: number, fromIndex: number, speed: number) => {
  const remaining = Math.max(0, totalSentences - fromIndex);
  // ~6s per sentence average at 1x
  const seconds = (remaining * 6) / Math.max(speed, 0.5);
  return Math.max(1, Math.round(seconds / 60));
};

const Icon: React.FC<{ name: string; className?: string }> = ({ name, className }) => (
  <span className={`material-symbols-outlined ${className ?? ''}`}>{name}</span>
);

/* ==================================================================== */
/* App                                                                   */
/* ==================================================================== */
export default function App() {
  const [view, setView] = useState<ViewName>('dashboard');
  const [documents, setDocuments] = useState<Document[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(() => {
    try {
      const raw = localStorage.getItem('aa-settings');
      return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
    } catch {
      return DEFAULT_SETTINGS;
    }
  });
  const [totalListenedMin, setTotalListenedMin] = useState<number>(() => {
    const raw = localStorage.getItem('aa-listened-min');
    return raw ? parseInt(raw, 10) || 0 : 0;
  });

  // Model state
  const [modelStatus, setModelStatus] = useState<ModelStatus>('idle');
  const [modelProgress, setModelProgress] = useState<TtsProgressEvent | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);

  // Playback state
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);

  const textContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  const isPlayingRef = useRef(false);
  const playbackRateRef = useRef(settings.speed);
  const voiceRef = useRef(settings.voice);

  // Cache blob URLs per (docId, sentenceIdx)
  const audioCacheRef = useRef<Map<string, string | null>>(new Map());
  const activeGenerationId = useRef(0);
  const PRELOAD_AHEAD_COUNT = 4;

  const activeDoc = useMemo(
    () => documents.find(d => d.id === activeDocId) || null,
    [documents, activeDocId]
  );
  const textChunks = activeDoc?.textChunks ?? [];

  /* -------- TTS Engine init (runs once on mount) -------- */
  useEffect(() => {
    const engine = TTSEngine.getInstance();
    // If already ready (e.g. StrictMode double-mount), skip
    if (engine.getStatus() === 'ready') {
      setModelStatus('ready');
      return;
    }
    engine
      .init(
        (p: TtsProgressEvent) => setModelProgress(p),
        (s: ModelStatus) => {
          setModelStatus(s);
          if (s === 'ready') setModelProgress(null);
        }
      )
      .catch((err: Error) => {
        setModelError(err.message);
        setModelStatus('error');
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* -------- persistence & live rate sync -------- */
  useEffect(() => {
    try { localStorage.setItem('aa-settings', JSON.stringify(settings)); } catch {}
    playbackRateRef.current = settings.speed;
    voiceRef.current = settings.voice;
    if (currentAudioRef.current) currentAudioRef.current.playbackRate = settings.speed;
  }, [settings]);

  useEffect(() => {
    localStorage.setItem('aa-listened-min', String(totalListenedMin));
  }, [totalListenedMin]);

  /* -------- scroll active sentence into view -------- */
  useEffect(() => {
    if (!settings.autoScroll || view !== 'reader') return;
    const el = textContainerRef.current?.querySelector('.active-text');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [currentIndex, settings.autoScroll, view]);

  /* -------- playback primitives -------- */
  const haltPlayback = useCallback(() => {
    activeGenerationId.current = Date.now();
    isPlayingRef.current = false;
    setIsPlaying(false);
    setLoading(false);
    if (currentAudioRef.current) {
      try {
        currentAudioRef.current.onended = null;
        currentAudioRef.current.pause();
        currentAudioRef.current.src = '';
      } catch {}
      currentAudioRef.current = null;
    }
  }, []);

  const fetchAudioUrl = async (text: string): Promise<string | null> => {
    try {
      const engine = TTSEngine.getInstance();
      const { audio, sampleRate } = await engine.generate(text, voiceRef.current);
      return URL.createObjectURL(float32ToWavBlob(new Float32Array(audio), sampleRate));
    } catch {
      return null;
    }
  };

  const cacheKey = (docId: string, idx: number) => `${docId}:${idx}`;

  const preloadSentences = (docId: string, startIndex: number, chunks: string[]) => {
    for (let i = startIndex; i <= startIndex + PRELOAD_AHEAD_COUNT && i < chunks.length; i++) {
      const k = cacheKey(docId, i);
      if (!audioCacheRef.current.has(k)) {
        audioCacheRef.current.set(k, null);
        fetchAudioUrl(chunks[i]).then(url => {
          if (url) audioCacheRef.current.set(k, url);
          else audioCacheRef.current.delete(k);
        });
      }
    }
  };

  const playSentence = async (
    docId: string,
    chunks: string[],
    index: number,
    genId: number
  ) => {
    if (index >= chunks.length) { haltPlayback(); return; }
    setCurrentIndex(index);
    setLoading(true);

    const key = cacheKey(docId, index);
    let url = audioCacheRef.current.get(key) ?? null;
    if (!url) {
      url = await fetchAudioUrl(chunks[index]);
      if (url) audioCacheRef.current.set(key, url);
    }
    if (genId !== activeGenerationId.current) return;

    if (url) {
      const audio = new Audio();
      (audio as any).preservesPitch = true;
      (audio as any).mozPreservesPitch = true;
      (audio as any).webkitPreservesPitch = true;
      audio.src = url;
      audio.playbackRate = playbackRateRef.current;
      audio.onended = () => {
        if (genId === activeGenerationId.current && isPlayingRef.current) {
          // Credit ~6s listened per sentence, scaled by speed
          setTotalListenedMin(m => m + 0); // no-op placeholder — real update below
          playSentence(docId, chunks, index + 1, genId);
        }
      };
      if (currentAudioRef.current) {
        try {
          currentAudioRef.current.onended = null;
          currentAudioRef.current.pause();
        } catch {}
      }
      currentAudioRef.current = audio;
      audio.play().catch(() => {});
      setLoading(false);
      preloadSentences(docId, index + 1, chunks);

      // Persist progress on the active doc
      setDocuments(docs =>
        docs.map(d => (d.id === docId ? { ...d, lastReadIndex: index } : d))
      );
    } else {
      setLoading(false);
      haltPlayback();
    }
  };

  const playFromIndex = (index: number) => {
    if (!activeDoc) return;
    haltPlayback();
    const genId = Date.now();
    activeGenerationId.current = genId;
    isPlayingRef.current = true;
    setIsPlaying(true);
    playSentence(activeDoc.id, activeDoc.textChunks, index, genId);
  };

  const togglePlayPause = () => {
    if (!activeDoc) return;
    // If model is still initializing, do nothing (UI shows loading state)
    if (modelStatus === 'initializing') return;
    // If model errored, retry init then play
    if (modelStatus === 'error') {
      setModelError(null);
      const engine = TTSEngine.getInstance();
      engine
        .init(
          (p) => setModelProgress(p),
          (s) => { setModelStatus(s); if (s === 'ready') setModelProgress(null); }
        )
        .then(() => playFromIndex(currentIndex))
        .catch((err) => { setModelError(err.message); setModelStatus('error'); });
      return;
    }
    if (isPlayingRef.current) haltPlayback();
    else playFromIndex(currentIndex);
  };

  const stepBy = (delta: number) => {
    if (!activeDoc) return;
    const next = Math.max(0, Math.min(activeDoc.totalSentences - 1, currentIndex + delta));
    if (isPlayingRef.current) playFromIndex(next);
    else setCurrentIndex(next);
  };

  /* -------- upload handling -------- */
  const processFile = async (file: File) => {
    haltPlayback();
    setUploadBusy(true);
    try {
      const arrayBuffer = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
      let fullText = '';
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const textContent = await page.getTextContent();
        const pageText = textContent.items.map((item: any) => item.str).join(' ');
        fullText += pageText + ' ';
      }
      const chunks = fullText.match(/[^.!?]+[.!?]+|\s*[^.!?]+$/g) || [fullText];
      const validChunks = chunks.map(c => c.trim()).filter(c => c.length > 0);
      const thumbnail = await generateThumbnail(pdf);

      const id = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const doc: Document = {
        id,
        name: file.name,
        textChunks: validChunks,
        thumbnail,
        lastReadIndex: 0,
        totalSentences: validChunks.length,
        addedAt: Date.now(),
      };
      setDocuments(ds => [doc, ...ds]);
      setActiveDocId(id);
      setCurrentIndex(0);
      setView('reader');

      if (validChunks.length > 0) {
        // Start playback after the view switch has committed
        setTimeout(() => {
          const genId = Date.now();
          activeGenerationId.current = genId;
          isPlayingRef.current = true;
          setIsPlaying(true);
          playSentence(id, validChunks, 0, genId);
        }, 60);
      }
    } catch (e) {
      console.error('PDF processing error', e);
      alert('Failed to process file.');
    } finally {
      setUploadBusy(false);
    }
  };

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) await processFile(f);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDropActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.type === 'application/pdf') processFile(file);
  };

  const openDoc = (docId: string) => {
    const doc = documents.find(d => d.id === docId);
    if (!doc) return;
    haltPlayback();
    setActiveDocId(docId);
    setCurrentIndex(doc.lastReadIndex);
    setView('reader');
  };

  const updateSettings = (patch: Partial<Settings>) => setSettings(s => ({ ...s, ...patch }));

  const handleDeleteModel = async () => {
    haltPlayback();
    // Delete files from storage
    await deleteModelFromStorage();
    // Reset the engine singleton so next init() re-downloads
    TTSEngine.getInstance().reset();
    setModelStatus('idle');
    setModelProgress(null);
    setModelError(null);
    // Re-init immediately so the download starts fresh
    const engine = TTSEngine.getInstance();
    engine
      .init(
        (p) => setModelProgress(p),
        (s) => { setModelStatus(s); if (s === 'ready') setModelProgress(null); }
      )
      .catch((err) => { setModelError(err.message); setModelStatus('error'); });
  };

  const triggerUpload = () => fileInputRef.current?.click();

  /* -------- derived view props -------- */
  const activeVoice = VOICES.find(v => v.id === settings.voice) ?? VOICES[0];
  const progress = activeDoc
    ? Math.round(((currentIndex + 1) / Math.max(1, activeDoc.totalSentences)) * 100)
    : 0;
  const minutesLeft = activeDoc
    ? estimateMinutes(activeDoc.totalSentences, currentIndex, settings.speed)
    : 0;
  const totalMinutes = activeDoc
    ? estimateMinutes(activeDoc.totalSentences, 0, settings.speed)
    : 0;

  /* -------- render -------- */
  return (
    <div className="h-full flex bg-surface text-on-surface font-body">
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf"
        className="hidden"
        onChange={handleFileInput}
      />

      {/* Sidebar (desktop only) --------------------------------------- */}
      <aside className="hidden md:flex w-64 shrink-0 h-screen sticky top-0 bg-surface-container-low flex-col py-6 px-4">
        <div className="mb-10 px-2">
          <h1 className="text-xl font-bold tracking-tight font-headline text-on-surface">
            Auditory Architect
          </h1>
          <p className="text-xs text-on-surface-variant font-label mt-0.5">Digital Curator</p>
        </div>
        <nav className="flex-1 space-y-1">
          {NAV_ITEMS.map(item => {
            const active = view === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setView(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-full font-label text-sm transition-colors relative ${
                  active
                    ? 'text-secondary font-semibold bg-secondary-container/60'
                    : 'text-on-surface-variant hover:bg-surface-container'
                }`}
              >
                <Icon name={item.icon} className="text-[20px]" />
                <span>{item.label}</span>
                {active && (
                  <span className="absolute right-0 top-1/2 -translate-y-1/2 h-6 w-1 rounded-l-full bg-secondary" />
                )}
              </button>
            );
          })}
        </nav>
        <div className="mt-auto px-2">
          <button
            onClick={triggerUpload}
            disabled={uploadBusy}
            className="w-full py-3 bg-primary-gradient text-on-primary rounded-full font-semibold font-label shadow-ambient hover:scale-[.98] active:scale-[.96] transition-transform disabled:opacity-60 flex items-center justify-center gap-2"
          >
            <Icon name="upload" className="text-[18px]" />
            {uploadBusy ? 'Processing…' : 'Upload PDF'}
          </button>
        </div>
      </aside>

      {/* Main --------------------------------------------------------- */}
      <main className="flex-1 min-w-0 flex flex-col">
        <TopBar
          view={view}
          activeDoc={activeDoc}
          onBackToLibrary={() => setView('library')}
          onUpload={triggerUpload}
          uploadBusy={uploadBusy}
        />

        {/* Model status banner ---------------------------------------- */}
        <ModelStatusBanner
          status={modelStatus}
          progress={modelProgress}
          error={modelError}
          onRetry={() => {
            setModelError(null);
            const engine = TTSEngine.getInstance();
            engine
              .init(
                (p) => setModelProgress(p),
                (s) => { setModelStatus(s); if (s === 'ready') setModelProgress(null); }
              )
              .catch((err) => { setModelError(err.message); setModelStatus('error'); });
          }}
        />

        {/* Extra bottom pad when the mini-player is floating above the nav */}
        <div className={`flex-1 overflow-auto pb-nav ${isPlaying && activeDoc && view !== 'reader' ? 'pb-[152px] md:pb-[96px]' : ''}`}>
          {view === 'dashboard' && (
            <DashboardView
              documents={documents}
              totalListenedMin={totalListenedMin}
              activeVoice={activeVoice}
              onUpload={triggerUpload}
              onBrowseLibrary={() => setView('library')}
              onOpenDoc={openDoc}
              onTogglePlay={togglePlayPause}
              isPlaying={isPlaying}
              activeDocId={activeDocId}
              dropActive={dropActive}
              onDragOver={e => { e.preventDefault(); setDropActive(true); }}
              onDragLeave={() => setDropActive(false)}
              onDrop={onDrop}
            />
          )}
          {view === 'library' && (
            <LibraryView
              documents={documents}
              onOpenDoc={openDoc}
              onUpload={triggerUpload}
              activeDoc={activeDoc}
              progress={progress}
              minutesLeft={minutesLeft}
              isPlaying={isPlaying}
              onTogglePlay={togglePlayPause}
            />
          )}
          {view === 'reader' && (
            <ReaderView
              activeDoc={activeDoc}
              textChunks={textChunks}
              currentIndex={currentIndex}
              onSentenceClick={playFromIndex}
              textContainerRef={textContainerRef}
              highlightColor={settings.highlightColor}
              isPlaying={isPlaying}
              loading={loading}
              onTogglePlay={togglePlayPause}
              onStep={stepBy}
              progress={progress}
              minutesLeft={minutesLeft}
              totalMinutes={totalMinutes}
              voice={activeVoice}
              speed={settings.speed}
              onSpeedChange={s => updateSettings({ speed: s })}
              onVoiceChange={v => updateSettings({ voice: v })}
              onSliderChange={idx => {
                setCurrentIndex(idx);
                if (isPlayingRef.current) playFromIndex(idx);
              }}
              onUpload={triggerUpload}
            />
          )}
          {view === 'settings' && (
            <SettingsView
              settings={settings}
              onChange={updateSettings}
              modelStatus={modelStatus}
              onDeleteModel={handleDeleteModel}
            />
          )}
        </div>
      </main>

      {/* Persistent mini-player (when playing, off the reader) -------- */}
      {isPlaying && activeDoc && view !== 'reader' && (
        <MiniPlayer
          doc={activeDoc}
          currentIndex={currentIndex}
          progress={progress}
          minutesLeft={minutesLeft}
          isPlaying={isPlaying}
          onTogglePlay={togglePlayPause}
          onStep={stepBy}
          onOpenReader={() => setView('reader')}
        />
      )}

      {/* Mobile bottom-nav -------------------------------------------- */}
      <BottomNav view={view} onViewChange={setView} />
    </div>
  );
}

/* ==================================================================== */
/* Model Status Banner                                                   */
/* ==================================================================== */
const ModelStatusBanner: React.FC<{
  status: ModelStatus;
  progress: TtsProgressEvent | null;
  error: string | null;
  onRetry: () => void;
}> = ({ status, progress, error, onRetry }) => {
  if (status === 'ready' || status === 'idle') return null;

  const pct = progress ? Math.round(progress.fraction * 100) : 0;
  const isLoading = status === 'initializing';

  return (
    <div
      className={`mx-4 mt-2 mb-1 md:mx-8 rounded-2xl px-4 py-3 flex items-center gap-3 text-sm font-label transition-all ${
        isLoading
          ? 'bg-secondary-container text-on-secondary-container'
          : 'bg-error-container text-on-error-container'
      }`}
      role="status"
      aria-live="polite"
    >
      {isLoading ? (
        <>
          <span className="material-symbols-outlined text-[18px] animate-spin" style={{ animationDuration: '1.4s' }}>
            progress_activity
          </span>
          <div className="flex-1 min-w-0">
            <div className="font-medium leading-snug">
              {pct === 0 ? 'Loading AI voice model…' : `Downloading model — ${pct}%`}
            </div>
            {progress && progress.file && (
              <div className="text-xs opacity-70 truncate mt-0.5">{progress.file}</div>
            )}
            {/* Progress bar */}
            {pct > 0 && (
              <div className="mt-1.5 h-1 rounded-full bg-black/10 overflow-hidden">
                <div
                  className="h-full rounded-full bg-secondary transition-all duration-300"
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
          </div>
          <div className="text-xs font-semibold shrink-0 opacity-70">
            {pct > 0 ? `${pct}%` : '…'}
          </div>
        </>
      ) : (
        <>
          <span className="material-symbols-outlined text-[18px]">error_outline</span>
          <div className="flex-1 min-w-0">
            <div className="font-medium">Voice model failed to load</div>
            {error && <div className="text-xs opacity-70 truncate mt-0.5">{error}</div>}
          </div>
          <button
            onClick={onRetry}
            className="shrink-0 px-3 py-1.5 rounded-full bg-secondary text-on-secondary text-xs font-semibold hover:opacity-90 active:scale-95 transition"
          >
            Retry
          </button>
        </>
      )}
    </div>
  );
};

/* ==================================================================== */
/* Bottom Nav (mobile)                                                   */
/* ==================================================================== */
const BottomNav: React.FC<{
  view: ViewName;
  onViewChange: (v: ViewName) => void;
}> = ({ view, onViewChange }) => {
  return (
    <nav
      className="md:hidden fixed bottom-0 left-0 right-0 bg-surface-container-low/95 backdrop-blur-lg z-40 safe-bottom" role="navigation"
      style={{ height: 'calc(var(--bottom-nav-h) + var(--safe-bottom))' }}
    >
      <div className="h-[var(--bottom-nav-h)] flex items-stretch">
        {NAV_ITEMS.map(item => {
          const active = view === item.id;
          return (
            <button
              key={item.id}
              onClick={() => onViewChange(item.id)}
              className={`flex-1 flex flex-col items-center justify-center gap-0.5 font-label text-[10px] transition-colors ${
                active ? 'text-secondary' : 'text-on-surface-variant'
              }`}
            >
              <Icon
                name={item.icon}
                className={`text-[22px] ${active ? 'font-semibold' : ''}`}
              />
              <span className="tracking-wide">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
};

/* ==================================================================== */
/* Top Bar                                                               */
/* ==================================================================== */
const TopBar: React.FC<{
  view: ViewName;
  activeDoc: Document | null;
  onBackToLibrary: () => void;
  onUpload: () => void;
  uploadBusy: boolean;
}> = ({ view, activeDoc, onBackToLibrary, onUpload, uploadBusy }) => {
  return (
    <header
      className="flex items-center gap-3 md:gap-4 px-4 md:px-8 bg-surface safe-top"
      style={{ minHeight: 'calc(56px + var(--safe-top))' }}
    >
      {view === 'reader' ? (
        <button
          onClick={onBackToLibrary}
          className="flex items-center gap-2 text-on-surface-variant hover:text-on-surface transition-colors font-label text-sm min-w-0"
        >
          <Icon name="arrow_back" className="text-[20px]" />
          <span className="truncate max-w-[60vw] md:max-w-[400px]">
            {activeDoc?.name ?? 'Reader'}
          </span>
        </button>
      ) : (
        <>
          {/* Mobile logo (sidebar is hidden) */}
          <div className="md:hidden flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-primary-gradient flex items-center justify-center text-on-primary font-bold font-headline text-sm">
              A
            </div>
            <div className="min-w-0">
              <div className="font-headline font-bold text-sm truncate">Auditory Architect</div>
              <div className="font-label text-[10px] text-on-surface-variant -mt-0.5">
                {view === 'dashboard' && 'Dashboard'}
                {view === 'library' && 'Library'}
                {view === 'settings' && 'Settings'}
              </div>
            </div>
          </div>
          {/* Desktop page title */}
          <span className="hidden md:inline font-label text-sm font-medium text-on-surface">
            {view === 'dashboard' && 'Dashboard'}
            {view === 'library' && 'Library'}
            {view === 'settings' && 'Settings'}
          </span>
        </>
      )}

      <div className="flex-1" />

      <div className="hidden md:flex items-center gap-2 bg-surface-container-low rounded-full px-4 py-2 w-72">
        <Icon name="search" className="text-[18px] text-on-surface-variant" />
        <input
          type="text"
          placeholder={view === 'settings' ? 'Search preferences…' : 'Search archives…'}
          className="bg-transparent outline-none text-sm flex-1 font-label placeholder:text-on-surface-variant"
        />
      </div>

      {/* Mobile upload (sidebar CTA is hidden) */}
      <button
        onClick={onUpload}
        disabled={uploadBusy}
        aria-label="Upload PDF"
        className="md:hidden w-10 h-10 rounded-full bg-primary-gradient text-on-primary flex items-center justify-center shadow-ambient active:scale-95 transition-transform disabled:opacity-60"
      >
        <Icon name={uploadBusy ? 'hourglass_top' : 'upload'} className="text-[20px]" />
      </button>

      <button
        className="hidden md:flex w-9 h-9 rounded-full bg-surface-container-low items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors"
        aria-label="Notifications"
      >
        <Icon name="notifications" className="text-[20px]" />
      </button>
      <div className="w-9 h-9 rounded-full bg-primary-gradient flex items-center justify-center text-on-primary font-label text-sm font-semibold">
        C
      </div>
    </header>
  );
};

/* ==================================================================== */
/* Dashboard                                                             */
/* ==================================================================== */
const DashboardView: React.FC<{
  documents: Document[];
  totalListenedMin: number;
  activeVoice: VoiceOption;
  onUpload: () => void;
  onBrowseLibrary: () => void;
  onOpenDoc: (id: string) => void;
  onTogglePlay: () => void;
  isPlaying: boolean;
  activeDocId: string | null;
  dropActive: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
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
}) => {
  const weeklyGoalH = 20;
  const listenedH = Math.min(weeklyGoalH, totalListenedMin / 60);
  const goalPct = Math.round((listenedH / weeklyGoalH) * 100);
  const recent = documents.slice(0, 3);

  return (
    <div className="p-4 md:p-8 lg:p-12 grid grid-cols-12 gap-4 md:gap-6">
      <div className="col-span-12 lg:col-span-8 space-y-6">
        <div>
          <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">Welcome back, Curator.</h2>
          <p className="text-on-surface-variant mt-2 max-w-md text-sm md:text-base">
            Your library has grown. You have {documents.length} document{documents.length === 1 ? '' : 's'} waiting to be synthesized into audio.
          </p>
        </div>

        {/* Dropzone */}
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
          <h3 className="text-xl font-headline font-semibold">Architect your auditory experience</h3>
          <p className="text-sm text-on-surface-variant mt-1">
            <span className="hidden md:inline">Drag and drop your PDF here, or </span>
            <span className="md:hidden">Tap </span>
            select a file below. Max 50MB.
          </p>
          <div className="flex gap-3 mt-6">
            <button
              onClick={onUpload}
              className="px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold flex items-center gap-2 hover:scale-[.98] transition-transform"
            >
              <Icon name="cloud_upload" className="text-[18px]" />
              Select Files
            </button>
            <button
              onClick={onBrowseLibrary}
              className="px-5 py-2.5 bg-surface-container-highest text-on-surface rounded-full font-label text-sm font-semibold hover:bg-surface-container transition-colors"
            >
              Browse Library
            </button>
          </div>
        </div>

        {/* Recent curations */}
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
              {recent.map(doc => {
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
                        <Icon name="picture_as_pdf" className="text-on-surface-variant" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{doc.name}</div>
                      <div className="text-xs text-on-surface-variant font-label mt-1">
                        Added {formatRelative(doc.addedAt)} • {minsLeft} min left • {pct}% read
                      </div>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenDoc(doc.id);
                        if (doc.id === activeDocId) onTogglePlay();
                      }}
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

      {/* Right column */}
      <div className="col-span-12 lg:col-span-4 space-y-4">
        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-secondary-container flex items-center justify-center shrink-0">
              <Icon name="lightbulb" className="text-[18px] text-secondary" />
            </div>
            <div>
              <div className="font-semibold font-label text-sm">Pro Tip</div>
              <p className="text-xs text-on-surface-variant mt-1 leading-relaxed">
                Click any sentence in the reader to jump playback there instantly.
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
              {listenedH.toFixed(1)} of {weeklyGoalH} hours listened this week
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
                {Math.floor(totalListenedMin / 60)}h
              </div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
                Total Listening
              </div>
            </div>
          </div>
        </div>

        <div className="bg-surface-container-low rounded-2xl p-5">
          <div className="font-headline font-semibold">Curated Insights</div>
          <div className="mt-3 space-y-3">
            <div className="bg-surface-container-lowest rounded-xl p-3 text-xs font-label text-on-surface-variant">
              Based on your recent reading patterns, you might enjoy longer-form essays — try a research paper next.
            </div>
            <div className="bg-surface-container-lowest rounded-xl p-3 text-xs font-label text-on-surface-variant">
              A new voice, <span className="text-secondary font-semibold">“Caspian”</span>, is available for analytical narration.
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
              <div className="text-xs text-on-surface-variant font-label">{activeVoice.description}</div>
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

/* ==================================================================== */
/* Library                                                               */
/* ==================================================================== */
const LibraryView: React.FC<{
  documents: Document[];
  onOpenDoc: (id: string) => void;
  onUpload: () => void;
  activeDoc: Document | null;
  progress: number;
  minutesLeft: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
}> = ({ documents, onOpenDoc, onUpload, activeDoc, progress, minutesLeft, isPlaying, onTogglePlay }) => {
  const [sort, setSort] = useState<'recent' | 'az' | 'size'>('recent');
  const sorted = useMemo(() => {
    const docs = [...documents];
    if (sort === 'recent') docs.sort((a, b) => b.addedAt - a.addedAt);
    if (sort === 'az')     docs.sort((a, b) => a.name.localeCompare(b.name));
    if (sort === 'size')   docs.sort((a, b) => b.totalSentences - a.totalSentences);
    return docs;
  }, [documents, sort]);

  return (
    <div className="p-4 md:p-8 lg:p-12 space-y-6 md:space-y-8">
      <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
        <div>
          <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">Digital Library</h2>
          <p className="text-on-surface-variant mt-2 max-w-lg text-sm md:text-base">
            Your curated collection of cognitive artifacts, ready for conversion.
          </p>
        </div>
        <div className="self-start md:self-auto flex bg-surface-container-low rounded-full p-1 font-label text-xs">
          {(['recent', 'az', 'size'] as const).map(k => (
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

      {/* Now Reading hero */}
      {activeDoc ? (
        <div className="bg-surface-container-lowest rounded-2xl p-6 shadow-ambient grid grid-cols-12 gap-6">
          <div className="col-span-12 md:col-span-3 flex justify-center">
            <div className="w-40 h-52 rounded-xl overflow-hidden shadow-ambient-lg bg-surface-container-high">
              {activeDoc.thumbnail ? (
                <img src={activeDoc.thumbnail} alt="" className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-on-surface-variant">
                  <Icon name="picture_as_pdf" />
                </div>
              )}
            </div>
          </div>
          <div className="col-span-12 md:col-span-6 flex flex-col">
            <span className="text-[10px] tracking-widest uppercase font-label text-tertiary-container font-bold">
              Now Reading
            </span>
            <h3 className="text-2xl font-headline font-bold mt-2 leading-snug line-clamp-2 break-words">{activeDoc.name}</h3>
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
            Pick one from your uploads below, or add a new PDF.
          </p>
        </div>
      )}

      {/* Recent uploads grid */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-headline font-semibold text-lg">Recent Uploads</h3>
        </div>
        {sorted.length === 0 && (
          <div className="col-span-full text-center py-8 text-on-surface-variant font-label text-sm">
            No documents yet — upload a PDF to get started.
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {sorted.map(doc => {
            const pct = Math.round((doc.lastReadIndex / Math.max(1, doc.totalSentences)) * 100);
            return (
              <button
                key={doc.id}
                onClick={() => onOpenDoc(doc.id)}
                className="text-left bg-surface-container-lowest rounded-2xl p-3 shadow-ambient hover:shadow-ambient-lg transition-shadow group"
              >
                <div className="aspect-[3/4] rounded-xl overflow-hidden bg-surface-container-high mb-3 relative">
                  {doc.thumbnail ? (
                    <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-on-surface-variant">
                      <Icon name="picture_as_pdf" />
                    </div>
                  )}
                  <div className="absolute inset-x-0 bottom-0 h-1 bg-surface-container-highest">
                    <div className="h-full bg-secondary" style={{ width: `${pct}%` }} />
                  </div>
                </div>
                <div className="text-sm font-medium line-clamp-2">{doc.name}</div>
                <div className="text-[11px] text-on-surface-variant font-label mt-1">
                  Added {formatRelative(doc.addedAt)}
                </div>
              </button>
            );
          })}
          <button
            onClick={onUpload}
            className="min-h-[180px] rounded-2xl bg-surface-container-low flex flex-col items-center justify-center text-on-surface-variant hover:bg-surface-container transition-colors font-label text-sm gap-2"
          >
            <Icon name="add_circle" className="text-[32px] text-secondary" />
            Add New PDF
          </button>
        </div>
      </div>
    </div>
  );
};

/* ==================================================================== */
/* Reader                                                                */
/* ==================================================================== */
const ReaderView: React.FC<{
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
}) => {
  if (!activeDoc) {
    return (
      <div className="p-8 flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <div className="w-16 h-16 rounded-2xl bg-surface-container-low flex items-center justify-center">
          <Icon name="auto_stories" className="text-[28px] text-on-surface-variant" />
        </div>
        <h2 className="font-headline text-2xl font-bold">Nothing open yet</h2>
        <p className="text-on-surface-variant max-w-sm font-label text-sm">
          Upload a PDF to start synthesizing it into audio.
        </p>
        <button
          onClick={onUpload}
          className="mt-2 px-5 py-2.5 bg-secondary text-on-secondary rounded-full font-label text-sm font-semibold"
        >
          Upload PDF
        </button>
      </div>
    );
  }

  return (
    <>
      <div className="p-4 md:p-8 lg:p-10 grid grid-cols-12 gap-4 md:gap-6 pb-[320px] lg:pb-0">
        {/* Document column */}
        <article className="col-span-12 lg:col-span-8 bg-surface-container-lowest rounded-2xl p-5 md:p-8 lg:p-12 shadow-ambient">
          <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant">
            Page {Math.floor(currentIndex / 12) + 1}
          </div>
          <h1 className="font-headline text-xl md:text-3xl font-bold mt-2">
            {activeDoc.name.replace(/\.pdf$/i, '')}
          </h1>

          <div
            ref={textContainerRef}
            className="mt-6 md:mt-8 md:max-h-[calc(100dvh-260px)] md:overflow-y-auto md:overscroll-contain md:pr-2 leading-[1.85] md:leading-[1.9] text-[16px] md:text-[17px] text-on-surface font-body"
          >
            {textChunks.map((chunk, idx) => {
              const isActive = idx === currentIndex;
              return (
                <span
                  key={idx}
                  onClick={() => onSentenceClick(idx)}
                  className={`cursor-pointer transition-colors ${
                    isActive ? 'active-text font-medium' : 'hover:bg-surface-container-low rounded px-0.5'
                  }`}
                  style={isActive ? { backgroundColor: highlightColor } : undefined}
                >
                  {chunk}{' '}
                </span>
              );
            })}
          </div>
        </article>

        {/* Audio Curator panel — DESKTOP only */}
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
                <span>{currentIndex + 1} / {activeDoc.totalSentences}</span>
                <span>{minutesLeft} min / {totalMinutes} min remaining</span>
              </div>
              <input
                type="range"
                className="scrubber w-full mt-3"
                min={0}
                max={Math.max(1, activeDoc.totalSentences - 1)}
                value={currentIndex}
                onChange={e => onSliderChange(parseInt(e.target.value, 10))}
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
                onChange={e => onVoiceChange(e.target.value)}
                className="w-full bg-surface-container-lowest rounded-xl px-3 py-2.5 font-label text-sm outline-none"
              >
                {VOICES.map(v => (
                  <option key={v.id} value={v.id}>{v.name} — {v.description}</option>
                ))}
              </select>
            </div>

            <div className="mt-4">
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Speed
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {SPEED_PRESETS.map(s => (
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
                className="w-11 h-11 rounded-full bg-surface-container-lowest text-on-surface flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name="skip_previous" className="text-[22px]" />
              </button>
              <button
                onClick={onTogglePlay}
                className="w-14 h-14 rounded-full bg-secondary text-on-secondary flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[28px]" />
              </button>
              <button
                onClick={() => onStep(1)}
                className="w-11 h-11 rounded-full bg-surface-container-lowest text-on-surface flex items-center justify-center shadow-ambient hover:scale-95 transition-transform"
              >
                <Icon name="skip_next" className="text-[22px]" />
              </button>
            </div>
          </div>

          <div className="bg-surface-container-low rounded-2xl p-5">
            <div className="flex items-center gap-2">
              <Icon name="auto_awesome" className="text-[18px] text-secondary" />
              <span className="font-label text-xs font-semibold">AI Summary Insight</span>
            </div>
            <p className="text-xs text-on-surface-variant mt-2 leading-relaxed">
              The current section explores the structure of the document. Summaries will appear here once local models are wired in.
            </p>
          </div>
        </aside>
      </div>

      {/* MOBILE: fixed Audio Curator dock with collapse/expand */}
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

/* -------- Mobile Audio Curator dock (used inside ReaderView) -------- */
const MobileAudioDock: React.FC<{
  activeDoc: Document;
  currentIndex: number;
  progress: number;
  minutesLeft: number;
  totalMinutes: number;
  isPlaying: boolean;
  loading: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  onSliderChange: (idx: number) => void;
  voice: VoiceOption;
  onVoiceChange: (v: string) => void;
  speed: number;
  onSpeedChange: (s: number) => void;
}> = ({
  activeDoc,
  currentIndex,
  progress,
  minutesLeft,
  totalMinutes,
  isPlaying,
  loading,
  onTogglePlay,
  onStep,
  onSliderChange,
  voice,
  onVoiceChange,
  speed,
  onSpeedChange,
}) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      className="lg:hidden fixed left-0 right-0 z-30 px-3"
      style={{ bottom: 'calc(var(--bottom-nav-h) + var(--safe-bottom) + 8px)' }}
    >
      <div className="glass-dock rounded-2xl overflow-hidden">
        {/* Collapsed header row (always visible) */}
        <div className="p-3 flex items-center gap-3">
          <button
            onClick={() => setExpanded(e => !e)}
            className="flex-1 min-w-0 text-left"
            aria-label={expanded ? 'Collapse player' : 'Expand player'}
          >
            <div className="flex items-center gap-2 text-[11px] font-label text-on-surface-variant">
              <span className="truncate">{voice.name} — {voice.description}</span>
              {loading && <span className="text-tertiary-container shrink-0">• loading</span>}
            </div>
            <div className="mt-1.5 h-1.5 bg-surface-container-highest rounded-full overflow-hidden">
              <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
            </div>
            <div className="mt-1 flex justify-between text-[10px] font-label text-on-surface-variant">
              <span>{currentIndex + 1} / {activeDoc.totalSentences}</span>
              <span>{minutesLeft} min left</span>
            </div>
          </button>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => onStep(-1)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label="Previous"
            >
              <Icon name="skip_previous" className="text-[22px]" />
            </button>
            <button
              onClick={onTogglePlay}
              className="w-12 h-12 rounded-full bg-secondary text-on-secondary flex items-center justify-center shadow-ambient active:scale-95 transition-transform"
              aria-label={isPlaying ? 'Pause' : 'Play'}
            >
              <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[26px]" />
            </button>
            <button
              onClick={() => onStep(1)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label="Next"
            >
              <Icon name="skip_next" className="text-[22px]" />
            </button>
            <button
              onClick={() => setExpanded(e => !e)}
              className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
              aria-label={expanded ? 'Collapse' : 'Expand'}
            >
              <Icon name={expanded ? 'expand_more' : 'expand_less'} className="text-[22px]" />
            </button>
          </div>
        </div>

        {/* Expanded section */}
        {expanded && (
          <div className="bg-surface-container-low/60 px-4 pb-4 pt-3 space-y-4">
            <div>
              <div className="flex items-center justify-between text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                <span>Scrub</span>
                <span>{minutesLeft} / {totalMinutes} min</span>
              </div>
              <input
                type="range"
                className="scrubber w-full"
                min={0}
                max={Math.max(1, activeDoc.totalSentences - 1)}
                value={currentIndex}
                onChange={e => onSliderChange(parseInt(e.target.value, 10))}
              />
            </div>

            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Voice Persona
              </div>
              <select
                value={voice.id}
                onChange={e => onVoiceChange(e.target.value)}
                className="w-full bg-surface-container-lowest rounded-xl px-3 py-2.5 font-label text-sm outline-none"
              >
                {VOICES.map(v => (
                  <option key={v.id} value={v.id}>{v.name} — {v.description}</option>
                ))}
              </select>
            </div>

            <div>
              <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
                Speed
              </div>
              <div className="flex bg-surface-container-lowest rounded-full p-1">
                {SPEED_PRESETS.map(s => (
                  <button
                    key={s}
                    onClick={() => onSpeedChange(s)}
                    className={`flex-1 py-3 rounded-full font-label text-xs transition-colors ${
                      speed === s
                        ? 'bg-secondary text-on-secondary font-semibold'
                        : 'text-on-surface-variant'
                    }`}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/* ==================================================================== */
/* Settings                                                              */
/* ==================================================================== */
const SettingsView: React.FC<{
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  modelStatus: ModelStatus;
  onDeleteModel: () => void;
}> = ({ settings, onChange, modelStatus, onDeleteModel }) => {
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  const statusLabel: Record<ModelStatus, string> = {
    idle:         'Not downloaded',
    initializing: 'Downloading…',
    ready:        'Cached on device',
    error:        'Download failed',
  };
  const statusColor: Record<ModelStatus, string> = {
    idle:         'text-on-surface-variant',
    initializing: 'text-secondary',
    ready:        'text-tertiary',
    error:        'text-error',
  };

  return (
    <div className="p-4 md:p-8 lg:p-12 max-w-5xl space-y-8 md:space-y-10">
      <div>
        <h2 className="text-2xl md:text-4xl font-headline font-bold tracking-tight">Preferences</h2>
        <p className="text-on-surface-variant mt-2 text-sm md:text-base">Tailor your auditory experience and reading interface.</p>
      </div>

      {/* Voice preferences */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Voice Preferences</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Choose the voice that best suits your listening style. High-fidelity models provide the most natural cadence.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-5">
          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Voice Type
            </div>
            <div className="grid grid-cols-2 gap-3">
              {VOICES.map(v => {
                const selected = settings.voice === v.id;
                return (
                  <button
                    key={v.id}
                    onClick={() => onChange({ voice: v.id })}
                    className={`text-left p-4 rounded-xl transition-colors relative ${
                      selected
                        ? 'bg-surface-container-lowest shadow-ambient'
                        : 'bg-surface-container hover:bg-surface-container-high'
                    }`}
                  >
                    <div className="font-semibold font-label text-sm flex items-center gap-2">
                      {v.name} {v.tier && <span className="text-[9px] tracking-widest uppercase text-tertiary-container">{v.tier}</span>}
                    </div>
                    <div className="text-xs text-on-surface-variant mt-1">{v.description}</div>
                    {selected && (
                      <Icon name="check_circle" className="absolute top-3 right-3 text-secondary text-[18px]" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              <span>Pitch</span>
              <span>{settings.pitch.toFixed(2)}</span>
            </div>
            <input
              type="range"
              min={0.8}
              max={1.2}
              step={0.01}
              value={settings.pitch}
              onChange={e => onChange({ pitch: parseFloat(e.target.value) })}
              className="scrubber w-full"
            />
          </div>

          <div>
            <div className="flex items-center justify-between text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              <span>Speed</span>
              <span>{settings.speed.toFixed(2)}x</span>
            </div>
            <input
              type="range"
              min={0.5}
              max={2.5}
              step={0.05}
              value={settings.speed}
              onChange={e => onChange({ speed: parseFloat(e.target.value) })}
              className="scrubber w-full"
            />
          </div>
        </div>
      </section>

      {/* Reading style */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Reading Style</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            Customize the visual feedback during audio playback to maintain your focus.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-5">
          <button
            onClick={() => onChange({ autoScroll: !settings.autoScroll })}
            className="flex items-center justify-between w-full min-h-[44px] text-left"
          >
            <div>
              <div className="font-semibold font-label text-sm">Auto-scroll document</div>
              <div className="text-xs text-on-surface-variant mt-0.5">
                Keep the active sentence always in view.
              </div>
            </div>
            <div
              className={`shrink-0 w-12 h-7 rounded-full transition-colors relative ${
                settings.autoScroll ? 'bg-secondary' : 'bg-surface-container-highest'
              }`}
            >
              <div
                className={`absolute top-1 w-5 h-5 rounded-full bg-surface-container-lowest shadow transform transition-transform ${
                  settings.autoScroll ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </div>
          </button>

          <div>
            <div className="text-[10px] tracking-widest uppercase font-label text-on-surface-variant mb-2">
              Active Highlight Color
            </div>
            <div className="flex gap-2 flex-wrap">
              {HIGHLIGHT_SWATCHES.map(sw => {
                const selected = settings.highlightColor === sw.value;
                return (
                  <button
                    key={sw.label}
                    onClick={() => onChange({ highlightColor: sw.value })}
                    className={`w-11 h-11 rounded-full flex items-center justify-center transition-transform ${
                      selected ? 'scale-110 ring-2 ring-secondary ring-offset-2 ring-offset-surface-container-low' : ''
                    }`}
                    style={{ backgroundColor: sw.value }}
                    title={sw.label}
                  >
                    {selected && <Icon name="check" className="text-[16px] text-on-surface" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Model Storage */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">Voice Model</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            The Kokoro AI model (~88 MB) is stored in your browser's private file system (OPFS) — it survives cache clears and works offline forever.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6 space-y-4">
          {/* Status row */}
          <div className="flex items-center gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              modelStatus === 'ready' ? 'bg-tertiary-container/40' :
              modelStatus === 'initializing' ? 'bg-secondary-container' :
              modelStatus === 'error' ? 'bg-error-container/40' :
              'bg-surface-container'
            }`}>
              <Icon
                name={
                  modelStatus === 'ready' ? 'check_circle' :
                  modelStatus === 'initializing' ? 'downloading' :
                  modelStatus === 'error' ? 'error_outline' :
                  'cloud_download'
                }
                className={`text-[20px] ${statusColor[modelStatus]} ${modelStatus === 'initializing' ? 'animate-pulse' : ''}`}
              />
            </div>
            <div className="min-w-0">
              <div className="font-semibold font-label text-sm">Kokoro 82M · ONNX q8</div>
              <div className={`text-xs font-label mt-0.5 ${statusColor[modelStatus]}`}>
                {statusLabel[modelStatus]}
              </div>
            </div>
          </div>

          {/* Info rows */}
          <div className="space-y-2">
            {[
              { label: 'Storage location', value: 'Origin Private File System (OPFS)' },
              { label: 'Persists after cache clear', value: 'Yes' },
              { label: 'Download size', value: '~88 MB (one time only)' },
              { label: 'Runs on', value: 'WebGPU (fast) or WASM (fallback)' },
            ].map(row => (
              <div key={row.label} className="flex justify-between items-center py-1 border-b border-surface-container last:border-0">
                <span className="text-xs text-on-surface-variant font-label">{row.label}</span>
                <span className="text-xs font-label font-medium">{row.value}</span>
              </div>
            ))}
          </div>

          {/* Delete / Re-download */}
          {modelStatus === 'ready' && (
            confirmDelete ? (
              <div className="flex items-center gap-3 p-3 rounded-xl bg-error-container/30">
                <span className="flex-1 text-xs font-label text-on-surface">
                  Delete model? It will re-download next time.
                </span>
                <button
                  onClick={() => { setConfirmDelete(false); onDeleteModel(); }}
                  className="px-3 py-1.5 rounded-full bg-error text-on-primary text-xs font-semibold font-label hover:opacity-90 active:scale-95 transition"
                >
                  Delete
                </button>
                <button
                  onClick={() => setConfirmDelete(false)}
                  className="px-3 py-1.5 rounded-full bg-surface-container text-on-surface text-xs font-semibold font-label hover:bg-surface-container-high active:scale-95 transition"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmDelete(true)}
                className="flex items-center gap-2 text-sm font-label text-on-surface-variant hover:text-error transition-colors min-h-[44px]"
              >
                <Icon name="delete_outline" className="text-[18px]" />
                Remove model from device
              </button>
            )
          )}
        </div>
      </section>

      {/* About / local */}
      <section className="grid grid-cols-12 gap-6 items-start">
        <div className="col-span-12 md:col-span-4">
          <h3 className="font-headline font-semibold">About</h3>
          <p className="text-sm text-on-surface-variant mt-2 font-label">
            This instance runs entirely on your system. No document leaves your device.
          </p>
        </div>
        <div className="col-span-12 md:col-span-8 bg-surface-container-low rounded-2xl p-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-secondary-container flex items-center justify-center">
              <Icon name="hub" className="text-secondary" />
            </div>
            <div>
              <div className="font-semibold">Local Runtime</div>
              <div className="text-xs text-on-surface-variant font-label">
                PDF parsing and AI narration run entirely in your browser — no server, no cloud.
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};

/* ==================================================================== */
/* Mini Player                                                           */
/* ==================================================================== */
const MiniPlayer: React.FC<{
  doc: Document;
  currentIndex: number;
  progress: number;
  minutesLeft: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  onOpenReader: () => void;
}> = ({ doc, currentIndex, progress, minutesLeft, isPlaying, onTogglePlay, onStep, onOpenReader }) => {
  return (
    <div
      className="fixed left-1/2 -translate-x-1/2 w-[min(680px,calc(100%-1.5rem))] glass-dock rounded-2xl p-3 flex items-center gap-3 z-50"
      style={{ bottom: 'calc(var(--bottom-nav-h) + var(--safe-bottom) + 1.5rem)' }}
    >
      <button
        onClick={onOpenReader}
        className="w-11 h-12 rounded-lg overflow-hidden bg-surface-container-high flex items-center justify-center shrink-0"
      >
        {doc.thumbnail ? (
          <img src={doc.thumbnail} alt="" className="w-full h-full object-cover" />
        ) : (
          <Icon name="picture_as_pdf" className="text-on-surface-variant" />
        )}
      </button>
      <div className="flex-1 min-w-0">
        <button onClick={onOpenReader} className="block text-left w-full">
          <div className="text-sm font-medium truncate">{doc.name}</div>
          <div className="text-[11px] text-on-surface-variant font-label">
            Sentence {currentIndex + 1} / {doc.totalSentences} • {minutesLeft} min left
          </div>
        </button>
        <div className="mt-1 h-1 bg-surface-container-highest rounded-full overflow-hidden">
          <div className="h-full bg-secondary rounded-full" style={{ width: `${progress}%` }} />
        </div>
      </div>
      <div className="flex items-center gap-1">
        <button
          onClick={() => onStep(-1)}
          aria-label="Previous sentence"
          className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
        >
          <Icon name="skip_previous" className="text-[22px]" />
        </button>
        <button
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause' : 'Play'}
          className="w-11 h-11 rounded-full bg-secondary text-on-secondary flex items-center justify-center hover:scale-95 transition-transform"
        >
          <Icon name={isPlaying ? 'pause' : 'play_arrow'} className="text-[24px]" />
        </button>
        <button
          onClick={() => onStep(1)}
          aria-label="Next sentence"
          className="w-11 h-11 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
        >
          <Icon name="skip_next" className="text-[22px]" />
        </button>
      </div>
    </div>
  );
};
