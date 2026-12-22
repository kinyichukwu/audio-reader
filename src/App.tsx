import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  TTSEngine,
  deleteModelFromStorage,
  normalizeVoiceId,
} from './tts';
import { watchInstallState, type InstallState } from './install';
import { exportDocumentAudio, type ExportProgress } from './export';
import { downloadBlob } from './audio';
import {
  cancelJob as cancelTtsJob,
  createJob as createTtsJob,
  downloadJob as downloadTtsJob,
  listJobs,
  resumeAll as resumeAllJobs,
  subscribe as subscribeJobs,
  totalStoredBytes,
  type JobRecord,
} from './jobs';
import {
  deleteDocument as deleteLibraryDocument,
  deleteDocumentFromServer,
  getAllDocuments,
  pushDocumentToServer,
  pushProgressToServer,
  putDocument,
  syncLibraryFromServer,
  updateProgress as updateLibraryProgress,
} from './library';
import { extractPdfDocument } from './pdf';
import {
  DEFAULT_SETTINGS,
  VOICES,
  estimateMinutes,
  type Document,
  type Settings,
  type ViewName,
  type VoiceOption,
} from './types';
import { useServerCapabilities } from './hooks/useServerCapabilities';
import { useAudioPlayback } from './hooks/useAudioPlayback';
import { BottomNav, Sidebar, TopBar } from './components/Navigation';
import { MiniPlayer } from './components/MiniPlayer';
import { ModelStatusBanner } from './components/ModelStatusBanner';
import { SummaryPanel } from './components/SummaryPanel';
import { DashboardView } from './views/DashboardView';
import { LibraryView } from './views/LibraryView';
import { ReaderView } from './views/ReaderView';
import { SettingsView } from './views/SettingsView';

export { Icon } from './components/Icon';

function loadInitialSettings(): Settings {
  try {
    const raw = localStorage.getItem('aa-settings');
    const parsed = raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : DEFAULT_SETTINGS;
    parsed.voice = normalizeVoiceId(parsed.voice);
    return parsed;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function loadDownloadedJobIds(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem('aa-downloaded-jobs') ?? '[]');
    return new Set<string>(
      Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [],
    );
  } catch {
    return new Set<string>();
  }
}

export default function App() {
  const [view, setView] = useState<ViewName>(
    () => (localStorage.getItem('aa-active-view') as ViewName) || 'dashboard',
  );
  const [documents, setDocuments] = useState<Document[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(() =>
    localStorage.getItem('aa-active-doc-id'),
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [settings, setSettings] = useState<Settings>(loadInitialSettings);
  const [totalListenedMin, setTotalListenedMin] = useState<number>(() => {
    const raw = localStorage.getItem('aa-listened-min');
    return raw ? parseFloat(raw) || 0 : 0;
  });

  const [uploadBusy, setUploadBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [showSummaryPanel, setShowSummaryPanel] = useState(false);

  // PWA install prompt state
  const [install, setInstall] = useState<InstallState | null>(null);
  const [installDismissed, setInstallDismissed] = useState<boolean>(
    () => localStorage.getItem('aa-install-dismissed') === '1',
  );
  useEffect(() => watchInstallState(setInstall), []);

  // Backend capabilities + QR code LAN URL
  const { serverCaps, lanUrl } = useServerCapabilities();

  // Jobs store state + browser-only fallback export progress
  const [jobs, setJobs] = useState<JobRecord[]>(() => listJobs());
  const [jobsReady, setJobsReady] = useState(false);
  const [primaryJobId, setPrimaryJobId] = useState<string | null>(null);
  const [storedMb, setStoredMb] = useState<number>(0);
  const [browserExporting, setBrowserExporting] = useState(false);
  const [browserExportProgress, setBrowserExportProgress] = useState<ExportProgress | null>(null);

  const downloadedRef = useRef<Set<string>>(loadDownloadedJobIds());
  const exportCancelRef = useRef(false);
  const textContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeDoc = useMemo(
    () => documents.find((d) => d.id === activeDocId) || null,
    [documents, activeDocId],
  );
  const textChunks = activeDoc?.textChunks ?? [];

  const handleSentenceProgress = useCallback((docId: string, index: number) => {
    setDocuments((docs) =>
      docs.map((d) => (d.id === docId ? { ...d, lastReadIndex: index } : d)),
    );
    updateLibraryProgress(docId, index).catch(console.error);
    void pushProgressToServer(docId, index);
  }, []);

  const handleListenedSeconds = useCallback((seconds: number) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    setTotalListenedMin((prev) => +(prev + seconds / 60).toFixed(2));
  }, []);

  const playback = useAudioPlayback({
    activeDoc,
    activeDocId,
    settings,
    onProgress: handleSentenceProgress,
    onListenedSeconds: handleListenedSeconds,
  });

  // Load local library immediately, then bi-directionally merge with server.
  useEffect(() => {
    let active = true;
    const syncActiveIndex = (docs: Document[]) => {
      const activeId = localStorage.getItem('aa-active-doc-id');
      if (activeId) {
        const doc = docs.find((d) => d.id === activeId);
        if (doc) playback.setCurrentIndex(doc.lastReadIndex);
      }
    };
    getAllDocuments()
      .then((docs) => {
        if (!active) return;
        setDocuments(docs);
        syncActiveIndex(docs);
        return syncLibraryFromServer();
      })
      .then((merged) => {
        if (!active || !merged) return;
        setDocuments(merged);
        syncActiveIndex(merged);
      })
      .catch(console.error);
    return () => {
      active = false;
    };
    // Run once on boot; playback.setCurrentIndex is a stable state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Rehydrate + sync background TTS jobs from server on boot.
  useEffect(() => {
    let mounted = true;
    const unsub = subscribeJobs(() => {
      if (mounted) setJobs(listJobs());
    });
    resumeAllJobs()
      .catch((err) => console.warn('[jobs] resumeAll failed', err))
      .finally(() => {
        if (!mounted) return;
        const currentJobs = listJobs();
        setJobs(currentJobs);
        let changed = false;
        for (const j of currentJobs) {
          if (j.status === 'done' && !downloadedRef.current.has(j.id)) {
            downloadedRef.current.add(j.id);
            changed = true;
          }
        }
        if (changed) {
          try {
            localStorage.setItem('aa-downloaded-jobs', JSON.stringify([...downloadedRef.current]));
          } catch {}
        }
        setJobsReady(true);
      });
    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  // Persist session & preferences to localStorage.
  useEffect(() => {
    if (activeDocId) localStorage.setItem('aa-active-doc-id', activeDocId);
    else localStorage.removeItem('aa-active-doc-id');
  }, [activeDocId]);

  useEffect(() => {
    localStorage.setItem('aa-active-view', view);
  }, [view]);

  useEffect(() => {
    try {
      localStorage.setItem('aa-settings', JSON.stringify(settings));
    } catch {}
  }, [settings]);

  useEffect(() => {
    localStorage.setItem('aa-listened-min', String(totalListenedMin));
  }, [totalListenedMin]);

  // Refresh stored-MB counter only while viewing Settings.
  const jobsCountAndStatus = useMemo(
    () => jobs.map((j) => `${j.id}:${j.status}`).join(','),
    [jobs],
  );
  useEffect(() => {
    if (view !== 'settings') return;
    totalStoredBytes()
      .then((b) => setStoredMb(b / 1024 / 1024))
      .catch(() => {});
  }, [view, jobsCountAndStatus]);

  // Auto-download jobs that complete during this session (once per job id).
  useEffect(() => {
    if (!jobsReady) return;
    for (const j of jobs) {
      if (j.status === 'done' && !downloadedRef.current.has(j.id)) {
        downloadedRef.current.add(j.id);
        try {
          localStorage.setItem('aa-downloaded-jobs', JSON.stringify([...downloadedRef.current]));
        } catch {}
        downloadTtsJob(j.id, settings.preferredFormat).catch((err) => {
          console.warn('[jobs] downloadJob failed', err);
        });
      }
    }
  }, [jobs, jobsReady, settings.preferredFormat]);

  // Keep active sentence scrolled into view in the Reader.
  useEffect(() => {
    if (!settings.autoScroll || view !== 'reader') return;
    const el = textContainerRef.current?.querySelector('.active-text');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [playback.currentIndex, settings.autoScroll, view]);

  /* -------- Settings & model actions -------- */
  const updateSettings = (patch: Partial<Settings>) => {
    const voiceChanged = patch.voice !== undefined && patch.voice !== settings.voice;
    const backendChanged =
      patch.ttsBackend !== undefined && patch.ttsBackend !== settings.ttsBackend;
    const wasPlaying = playback.isPlayingRef.current;

    if ((voiceChanged || backendChanged) && wasPlaying) playback.haltPlayback();
    setSettings((s) => ({ ...s, ...patch }));

    if (backendChanged) {
      const engine = TTSEngine.getInstance();
      engine.setMode(patch.ttsBackend!);
      engine.reset();
      playback.clearCaches();
      playback.resetModelState();
    }
    if (voiceChanged && wasPlaying) {
      playback.armResumeAfterVoiceChange();
    }
  };

  const handleDeleteModel = async () => {
    playback.haltPlayback();
    await deleteModelFromStorage();
    playback.clearCaches();
    TTSEngine.getInstance().reset();
    playback.resetModelState();
  };

  /* -------- Document upload, open, delete & search -------- */
  const triggerUpload = () => fileInputRef.current?.click();

  const processFile = async (file: File) => {
    playback.haltPlayback();
    setUploadBusy(true);
    try {
      const doc = await extractPdfDocument(file);
      setDocuments((ds) => [doc, ...ds]);
      putDocument(doc).catch(console.error);
      void pushDocumentToServer(doc);
      setActiveDocId(doc.id);
      playback.setCurrentIndex(0);
      setView('reader');

      if (doc.textChunks.length > 0) {
        setTimeout(() => {
          playback.playDocumentFromIndex(doc.id, doc.textChunks, 0);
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
    if (f) {
      playback.unlockPlayer();
      await processFile(f);
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDropActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.type === 'application/pdf') {
      playback.unlockPlayer();
      void processFile(file);
    }
  };

  const openDoc = (docId: string) => {
    const doc = documents.find((d) => d.id === docId);
    if (!doc) return;
    playback.haltPlayback();
    setActiveDocId(docId);
    playback.setCurrentIndex(doc.lastReadIndex);
    setView('reader');
  };

  const handleDeleteDoc = async (id: string) => {
    if (!confirm('Are you sure you want to delete this document?')) return;
    if (id === activeDocId) {
      playback.haltPlayback();
      setActiveDocId(null);
      playback.setCurrentIndex(0);
    }
    setDocuments((ds) => ds.filter((d) => d.id !== id));
    await deleteLibraryDocument(id);
    void deleteDocumentFromServer(id);
  };

  const handleSearchChange = (q: string) => {
    setSearchQuery(q);
    if (q.trim() && view !== 'library') {
      setView('library');
    }
  };

  /* -------- Full-document audio export -------- */
  const handleGenerateAudio = async () => {
    if (!activeDoc) return;
    playback.haltPlayback();
    exportCancelRef.current = false;

    const engine = TTSEngine.getInstance();
    if (engine.getStatus() === 'idle') {
      try {
        await engine.loadModel(settings.voice);
      } catch {}
    }

    if (engine.isServerBacked()) {
      try {
        const text = activeDoc.textChunks.join(' ').replace(/\s+/g, ' ').trim();
        const job = await createTtsJob({
          text,
          voice: settings.voice,
          title: activeDoc.name,
          pdfName: activeDoc.name,
          engine: serverCaps.fastTts ? settings.exportEngine : 'kokoro',
        });
        setPrimaryJobId(job.id);
      } catch (err) {
        console.error('[jobs] create failed', err);
        alert(
          err instanceof Error
            ? `Couldn't start audio job: ${err.message}`
            : "Couldn't start audio job.",
        );
      }
      return;
    }

    // Browser-only fallback (static deploys without a local server).
    setBrowserExporting(true);
    setBrowserExportProgress({
      done: 0,
      total: activeDoc.totalSentences,
      fraction: 0,
      audioSeconds: 0,
    });
    try {
      await playback.ensureVoiceReady();
      if (exportCancelRef.current) return;
      const result = await exportDocumentAudio({
        textChunks: activeDoc.textChunks,
        pdfName: activeDoc.name,
        voiceId: settings.voice,
        onProgress: (p) => setBrowserExportProgress(p),
        isCancelled: () => exportCancelRef.current,
      });
      downloadBlob(result.blob, result.filename);
      if (result.partial && !result.cancelled) {
        alert(
          `Audio generation stopped early${result.error ? ` (${result.error})` : ''}. ` +
            'The downloaded file contains only part of the document.',
        );
      }
    } catch (err) {
      console.error('[export] failed', err);
      alert(
        err instanceof Error ? `Audio generation failed: ${err.message}` : 'Audio generation failed.',
      );
    } finally {
      exportCancelRef.current = false;
      setBrowserExporting(false);
      setBrowserExportProgress(null);
    }
  };

  const handleCancelExport = () => {
    exportCancelRef.current = true;
    if (primaryJobId) {
      cancelTtsJob(primaryJobId).catch((err) => console.warn('[jobs] cancel failed', err));
      setPrimaryJobId(null);
    }
  };

  /* -------- Derived view props -------- */
  const primaryJob = useMemo(
    () => (primaryJobId ? jobs.find((j) => j.id === primaryJobId) ?? null : null),
    [jobs, primaryJobId],
  );
  const serverExporting = primaryJob
    ? primaryJob.status === 'running' || primaryJob.status === 'paused'
    : false;
  const exporting = serverExporting || browserExporting;
  const exportProgress: ExportProgress | null = serverExporting && primaryJob
    ? {
        done: primaryJob.completedCount,
        total: primaryJob.totalSentences,
        fraction: Math.min(1, primaryJob.completedCount / Math.max(1, primaryJob.totalSentences)),
        currentText: primaryJob.sentences[Math.max(0, primaryJob.completedCount - 1)],
        audioSeconds: primaryJob.audioSeconds ?? 0,
      }
    : browserExportProgress;

  const activeVoice: VoiceOption = VOICES.find((v) => v.id === settings.voice) ?? VOICES[0];
  const progress = activeDoc
    ? Math.round(((playback.currentIndex + 1) / Math.max(1, activeDoc.totalSentences)) * 100)
    : 0;
  const minutesLeft = activeDoc
    ? estimateMinutes(activeDoc.totalSentences, playback.currentIndex, settings.speed)
    : 0;
  const totalMinutes = activeDoc
    ? estimateMinutes(activeDoc.totalSentences, 0, settings.speed)
    : 0;

  return (
    <div className="h-full flex bg-surface text-on-surface font-body">
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf"
        className="hidden"
        onChange={handleFileInput}
      />

      <Sidebar
        view={view}
        onViewChange={setView}
        onUpload={triggerUpload}
        uploadBusy={uploadBusy}
      />

      <main className="flex-1 min-w-0 flex flex-col">
        <TopBar
          view={view}
          activeDoc={activeDoc}
          searchQuery={searchQuery}
          onSearchChange={handleSearchChange}
          onBackToLibrary={() => setView('library')}
          onUpload={triggerUpload}
          uploadBusy={uploadBusy}
          onSummarize={() => setShowSummaryPanel(true)}
        />

        <ModelStatusBanner
          status={playback.modelStatus}
          progress={playback.modelProgress}
          error={playback.modelError}
          onRetry={() => void playback.loadVoice(settings.voice)}
        />

        <div
          className={`flex-1 overflow-auto pb-nav ${
            playback.isPlaying && activeDoc && view !== 'reader' ? 'pb-[152px] md:pb-[96px]' : ''
          }`}
        >
          {view === 'dashboard' && (
            <DashboardView
              documents={documents}
              totalListenedMin={totalListenedMin}
              activeVoice={activeVoice}
              onUpload={triggerUpload}
              onBrowseLibrary={() => setView('library')}
              onOpenDoc={openDoc}
              onTogglePlay={playback.togglePlayPause}
              isPlaying={playback.isPlaying}
              activeDocId={activeDocId}
              dropActive={dropActive}
              onDragOver={(e) => {
                e.preventDefault();
                setDropActive(true);
              }}
              onDragLeave={() => setDropActive(false)}
              onDrop={onDrop}
              install={install}
              installDismissed={installDismissed}
              onDismissInstall={() => {
                setInstallDismissed(true);
                try {
                  localStorage.setItem('aa-install-dismissed', '1');
                } catch {}
              }}
            />
          )}
          {view === 'library' && (
            <LibraryView
              documents={documents}
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery('')}
              onOpenDoc={openDoc}
              onDeleteDoc={handleDeleteDoc}
              onUpload={triggerUpload}
              activeDoc={activeDoc}
              progress={progress}
              minutesLeft={minutesLeft}
              isPlaying={playback.isPlaying}
              onTogglePlay={playback.togglePlayPause}
            />
          )}
          {view === 'reader' && (
            <ReaderView
              activeDoc={activeDoc}
              textChunks={textChunks}
              currentIndex={playback.currentIndex}
              onSentenceClick={playback.playFromIndex}
              textContainerRef={textContainerRef}
              highlightColor={settings.highlightColor}
              isPlaying={playback.isPlaying}
              loading={playback.loading}
              onTogglePlay={playback.togglePlayPause}
              onStep={playback.stepBy}
              progress={progress}
              minutesLeft={minutesLeft}
              totalMinutes={totalMinutes}
              voice={activeVoice}
              speed={settings.speed}
              onSpeedChange={(s) => updateSettings({ speed: s })}
              onVoiceChange={(v) => updateSettings({ voice: v })}
              onSliderChange={playback.seekTo}
              onUpload={triggerUpload}
              onGenerateAudio={handleGenerateAudio}
              exporting={exporting}
              exportProgress={exportProgress}
              onCancelExport={handleCancelExport}
              exportEngine={settings.exportEngine}
              onExportEngineChange={(e) => updateSettings({ exportEngine: e })}
              serverAvailable={serverCaps.available}
              fastTtsAvailable={serverCaps.fastTts}
              mlxGpuAvailable={serverCaps.mlxGpu}
              onOpenSummary={() => setShowSummaryPanel(true)}
            />
          )}
          {view === 'settings' && (
            <SettingsView
              settings={settings}
              onChange={updateSettings}
              modelStatus={playback.modelStatus}
              modelProgress={playback.modelProgress}
              onDeleteModel={handleDeleteModel}
              lanUrl={lanUrl}
              storedMb={storedMb}
              hasTerminalJobs={jobs.some((j) =>
                ['done', 'cancelled', 'error'].includes(j.status),
              )}
              serverAvailable={serverCaps.available}
              fastTtsAvailable={serverCaps.fastTts}
              mlxGpuAvailable={serverCaps.mlxGpu}
            />
          )}
        </div>
      </main>

      {playback.isPlaying && activeDoc && view !== 'reader' && (
        <MiniPlayer
          doc={activeDoc}
          currentIndex={playback.currentIndex}
          progress={progress}
          minutesLeft={minutesLeft}
          isPlaying={playback.isPlaying}
          onTogglePlay={playback.togglePlayPause}
          onStep={playback.stepBy}
          onOpenReader={() => setView('reader')}
        />
      )}

      <BottomNav view={view} onViewChange={setView} />

      {showSummaryPanel && activeDoc && (
        <SummaryPanel doc={activeDoc} onClose={() => setShowSummaryPanel(false)} />
      )}
    </div>
  );
}
