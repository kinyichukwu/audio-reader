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
  computeJobEtaSeconds,
  createJob as createTtsJob,
  downloadJob as downloadTtsJob,
  getM4bProgress,
  listJobs,
  resumeAll as resumeAllJobs,
  subscribe as subscribeJobs,
  totalStoredBytes,
  type AudioFormat,
  type JobRecord,
  type JobStatus,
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
import {
  deleteAnnotation,
  deleteAnnotationFromServer,
  deleteAnnotationsForDoc,
  listAnnotationsForDoc,
  pushAnnotationToServer,
  syncAnnotationsForDoc,
  upsertAnnotation,
  type AnnotationRecord,
} from './annotations';
import { extractPdfDocument } from './pdf';
import { extractEpubDocument } from './epub';
import { createDocumentFromText, ingestArticleUrl } from './ingest';
import { findActiveChapter } from './readerUtils';
import { prepareNarration } from './narration';
import {
  VOICES,
  estimateMinutes,
  loadSettings,
  type ChapterInfo,
  type Document,
  type Settings,
  type ViewName,
  type VoiceOption,
} from './types';
import { useServerCapabilities } from './hooks/useServerCapabilities';
import { useAudioPlayback } from './hooks/useAudioPlayback';
import { stepSpeed, useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { AudiobookPlayer } from './components/AudiobookPlayer';
import { Icon } from './components/Icon';
import { MiniPlayer } from './components/MiniPlayer';
import { ModelStatusBanner } from './components/ModelStatusBanner';
import { BottomNav, Sidebar, TopBar } from './components/Navigation';
import { PasteInputModal } from './components/PasteInputModal';
import { SummaryPanel } from './components/SummaryPanel';
import { DashboardView } from './views/DashboardView';
import { LibraryView } from './views/LibraryView';
import { ReaderView } from './views/ReaderView';
import { SettingsView } from './views/SettingsView';

export { Icon } from './components/Icon';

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

function isEpubFile(file: File): boolean {
  return /\.epub$/i.test(file.name) || file.type === 'application/epub+zip';
}

function isPdfFile(file: File): boolean {
  return /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
}

function requestNotificationPermissionNonBlocking(): void {
  try {
    if (
      typeof window !== 'undefined' &&
      'Notification' in window &&
      Notification.permission === 'default' &&
      typeof Notification.requestPermission === 'function'
    ) {
      void Promise.resolve(Notification.requestPermission()).catch(() => {});
    }
  } catch {}
}

function fireAudioReadyNotification(title: string): void {
  try {
    if (
      typeof window !== 'undefined' &&
      'Notification' in window &&
      Notification.permission === 'granted'
    ) {
      const cleanTitle = title.replace(/\.(pdf|epub)$/i, '');
      new Notification('Audio ready', {
        body: `${cleanTitle} is ready to play or download.`,
      });
    }
  } catch {}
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
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [totalListenedMin, setTotalListenedMin] = useState<number>(() => {
    const raw = localStorage.getItem('aa-listened-min');
    return raw ? parseFloat(raw) || 0 : 0;
  });

  const [uploadBusy, setUploadBusy] = useState(false);
  const importController = useRef<AbortController | null>(null);
  const [importStatus, setImportStatus] = useState('');
  const [notice, setNotice] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const [showSummaryPanel, setShowSummaryPanel] = useState(false);
  const [pasteModalOpen, setPasteModalOpen] = useState(false);
  const [activeAudiobookJob, setActiveAudiobookJob] = useState<JobRecord | null>(null);
  const [annotations, setAnnotations] = useState<AnnotationRecord[]>([]);

  // Reader drawer/search UI states (also coordinated with keyboard shortcuts)
  const [showSearch, setShowSearch] = useState(false);
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Export completion toast
  const [completionToast, setCompletionToast] = useState<{
    id: string;
    title: string;
    job?: JobRecord;
  } | null>(null);

  // PWA install prompt state
  const [install, setInstall] = useState<InstallState | null>(null);
  const [installDismissed, setInstallDismissed] = useState<boolean>(
    () => localStorage.getItem('aa-install-dismissed') === '1',
  );
  useEffect(() => watchInstallState(setInstall), []);

  // Backend capabilities + QR code LAN URL
  const { serverCaps, lanUrl } = useServerCapabilities();
  const canExportOnServer = serverCaps.available && settings.ttsBackend === 'auto';
  const formats: AudioFormat[] = canExportOnServer && serverCaps.ffmpeg ? ['mp3', 'wav'] : ['wav'];
  if (canExportOnServer && serverCaps.m4b) formats.splice(1, 0, 'm4b');
  const selectedFormat = formats.includes(settings.preferredFormat) ? settings.preferredFormat : formats[0];

  // Jobs store state + browser-only fallback export progress
  const [jobs, setJobs] = useState<JobRecord[]>(() => listJobs());
  const [jobsReady, setJobsReady] = useState(false);
  const [primaryJobId, setPrimaryJobId] = useState<string | null>(null);
  const [storedMb, setStoredMb] = useState<number>(0);
  const [browserExporting, setBrowserExporting] = useState(false);
  const [browserExportProgress, setBrowserExportProgress] = useState<ExportProgress | null>(null);

  const downloadedRef = useRef<Set<string>>(loadDownloadedJobIds());
  const prevJobStatusesRef = useRef<Map<string, JobStatus>>(new Map());
  const prevJobsReadyRef = useRef(false);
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

  // Sync theme attribute on <html>
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);

  // Sync persisted TTS backend mode to TTSEngine on startup and changes.
  useEffect(() => {
    TTSEngine.getInstance().setMode(settings.ttsBackend);
  }, [settings.ttsBackend]);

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

  // Load and sync annotations for the active document.
  useEffect(() => {
    setShowSearch(false);
    setChaptersOpen(false);
    setAnnotationsOpen(false);

    if (!activeDocId) {
      setAnnotations([]);
      return;
    }

    let active = true;
    listAnnotationsForDoc(activeDocId)
      .then((local) => {
        if (!active) return;
        setAnnotations(local);
        return syncAnnotationsForDoc(activeDocId);
      })
      .then((synced) => {
        if (!active || !synced) return;
        setAnnotations(synced);
      })
      .catch(console.error);

    return () => {
      active = false;
    };
  }, [activeDocId]);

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
          if (j.status === 'done' && !j.failedCount && !downloadedRef.current.has(j.id)) {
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

  // Auto-download jobs & notify user when a running job transitions to done.
  useEffect(() => {
    if (!jobsReady) return;

    const nextMap = new Map<string, JobStatus>();
    for (const j of jobs) {
      nextMap.set(j.id, j.status);
    }

    if (!prevJobsReadyRef.current) {
      prevJobsReadyRef.current = true;
      prevJobStatusesRef.current = nextMap;
    } else {
      for (const j of jobs) {
        const prevStatus = prevJobStatusesRef.current.get(j.id);
        if (prevStatus === 'running' && j.status === 'done') {
          if (j.failedCount > 0) {
            setNotice('Some sections failed to render. Use Audio Jobs to retry them.');
            continue;
          }
          setCompletionToast({
            id: j.id,
            title: j.title || j.pdfName,
            job: j,
          });
          fireAudioReadyNotification(j.title || j.pdfName);
        }
      }
      prevJobStatusesRef.current = nextMap;
    }

    for (const j of jobs) {
      if (j.status === 'done' && !j.failedCount && !downloadedRef.current.has(j.id)) {
        downloadedRef.current.add(j.id);
        try {
          localStorage.setItem('aa-downloaded-jobs', JSON.stringify([...downloadedRef.current]));
        } catch {}
        const format = j.downloadFormat ?? settings.preferredFormat;
        downloadTtsJob(j.id, format).catch((err) => {
          setNotice(`${format.toUpperCase()} download failed. ${err.message}`);
        });
      }
    }
  }, [jobs, jobsReady, settings.preferredFormat]);

  /* -------- Settings & model actions -------- */
  const updateSettings = useCallback(
    (patch: Partial<Settings>) => {
      const nextPatch =
        patch.voice !== undefined ? { ...patch, voice: normalizeVoiceId(patch.voice) } : patch;
      const voiceChanged =
        nextPatch.voice !== undefined && nextPatch.voice !== settings.voice;
      const backendChanged =
        nextPatch.ttsBackend !== undefined && nextPatch.ttsBackend !== settings.ttsBackend;
      const wasPlaying = playback.isPlayingRef.current;

      const narrationChanged = voiceChanged || nextPatch.pronunciations !== undefined;
      if ((narrationChanged || backendChanged) && wasPlaying) playback.haltPlayback();
      setSettings((s) => ({ ...s, ...nextPatch }));

      if (backendChanged) {
        const engine = TTSEngine.getInstance();
        engine.setMode(nextPatch.ttsBackend!);
        engine.reset();
        playback.clearCaches();
        playback.resetModelState();
      }
      if (narrationChanged && wasPlaying) {
        playback.armResumeAfterVoiceChange();
      }
    },
    [settings.voice, settings.ttsBackend, playback],
  );

  const formatOptions = {
    formats,
    selected: selectedFormat,
    onSelect: (preferredFormat: AudioFormat) => updateSettings({ preferredFormat }),
  };

  const handleDeleteModel = async () => {
    playback.haltPlayback();
    await deleteModelFromStorage();
    playback.clearCaches();
    TTSEngine.getInstance().reset();
    playback.resetModelState();
  };

  /* -------- Document upload, ingest, open, delete & search -------- */
  const triggerUpload = () => fileInputRef.current?.click();

  const openNewDocument = useCallback(
    (doc: Document, autoPlay = false) => {
      setDocuments((ds) => [doc, ...ds]);
      putDocument(doc).catch(console.error);
      void pushDocumentToServer(doc);
      setActiveDocId(doc.id);
      playback.setCurrentIndex(0);
      setView('reader');

      if (autoPlay && doc.textChunks.length > 0) {
        playback.playDocumentFromIndex(doc.id, doc.textChunks, 0);
      }
    },
    [playback],
  );

  const processFile = async (file: File) => {
    if (importController.current) return;
    const controller = new AbortController();
    importController.current = controller;
    playback.haltPlayback();
    setUploadBusy(true);
    setNotice('');
    setImportStatus(`Opening ${file.name}…`);
    try {
      const doc = isEpubFile(file)
        ? await extractEpubDocument(file)
        : await extractPdfDocument(file, {
            onProgress: setImportStatus,
            onWarning: setNotice,
            signal: controller.signal,
          });
      if (!controller.signal.aborted) openNewDocument(doc, true);
    } catch (e) {
      if (controller.signal.aborted) return;
      console.error('File processing error', e);
      alert(
        e instanceof Error ? `Failed to process file: ${e.message}` : 'Failed to process file.',
      );
    } finally {
      importController.current = null;
      setImportStatus('');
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
    if (file && (isPdfFile(file) || isEpubFile(file))) {
      playback.unlockPlayer();
      void processFile(file);
    }
  };

  const handleImportUrl = async (url: string) => {
    playback.haltPlayback();
    const doc = await ingestArticleUrl(url);
    openNewDocument(doc, false);
  };

  const handleImportText = async (title: string, text: string) => {
    playback.haltPlayback();
    const doc = createDocumentFromText(title, text);
    openNewDocument(doc, false);
  };

  const openDoc = (docId: string, autoPlay = false) => {
    const doc = documents.find((d) => d.id === docId);
    if (!doc) return;
    if (doc.id !== activeDocId) {
      playback.haltPlayback();
      setActiveDocId(docId);
      playback.setCurrentIndex(doc.lastReadIndex);
    }
    setView('reader');
    if (autoPlay) playback.playDocumentFromIndex(doc.id, doc.textChunks, doc.lastReadIndex);
  };

  const handleDeleteDoc = async (id: string) => {
    if (!confirm('Are you sure you want to delete this document?')) return;
    if (id === activeDocId) {
      playback.haltPlayback();
      setActiveDocId(null);
      setAnnotations([]);
      playback.setCurrentIndex(0);
    }
    setDocuments((ds) => ds.filter((d) => d.id !== id));
    await deleteLibraryDocument(id);
    await deleteAnnotationsForDoc(id);
    void deleteDocumentFromServer(id);
  };

  const handleSearchChange = (q: string) => {
    setSearchQuery(q);
    if (q.trim() && view !== 'library') {
      setView('library');
    }
  };

  /* -------- Annotations handlers -------- */
  const handleToggleBookmark = useCallback(
    (sentenceIndex: number) => {
      if (!activeDoc || sentenceIndex < 0 || sentenceIndex >= activeDoc.textChunks.length) return;
      const existing = annotations.find(
        (a) => a.sentenceIndex === sentenceIndex && a.kind === 'bookmark',
      );
      if (existing) {
        setAnnotations((prev) => prev.filter((a) => a.id !== existing.id));
        deleteAnnotation(existing.id).catch(console.error);
        void deleteAnnotationFromServer(activeDoc.id, existing.id);
        return;
      }
      const now = Date.now();
      const record: AnnotationRecord = {
        id: `ann-${now}-${Math.random().toString(36).slice(2, 8)}`,
        docId: activeDoc.id,
        sentenceIndex,
        kind: 'bookmark',
        sentenceText: activeDoc.textChunks[sentenceIndex] ?? '',
        chapterTitle: findActiveChapter(activeDoc.chapters, sentenceIndex)?.title,
        createdAt: now,
        updatedAt: now,
      };
      setAnnotations((prev) => [...prev, record]);
      upsertAnnotation(record).catch(console.error);
      void pushAnnotationToServer(record);
    },
    [activeDoc, annotations],
  );

  const handleSaveHighlight = useCallback(
    (sentenceIndex: number, color: string) => {
      if (!activeDoc || sentenceIndex < 0 || sentenceIndex >= activeDoc.textChunks.length) return;
      const existing = annotations.find(
        (a) => a.sentenceIndex === sentenceIndex && a.kind === 'highlight',
      );
      if (existing && existing.color === color) {
        setAnnotations((prev) => prev.filter((a) => a.id !== existing.id));
        deleteAnnotation(existing.id).catch(console.error);
        void deleteAnnotationFromServer(activeDoc.id, existing.id);
        return;
      }
      const now = Date.now();
      const record: AnnotationRecord = existing
        ? { ...existing, color, updatedAt: now }
        : {
            id: `ann-${now}-${Math.random().toString(36).slice(2, 8)}`,
            docId: activeDoc.id,
            sentenceIndex,
            kind: 'highlight',
            color,
            sentenceText: activeDoc.textChunks[sentenceIndex] ?? '',
            chapterTitle: findActiveChapter(activeDoc.chapters, sentenceIndex)?.title,
            createdAt: now,
            updatedAt: now,
          };
      setAnnotations((prev) =>
        existing ? prev.map((a) => (a.id === existing.id ? record : a)) : [...prev, record],
      );
      upsertAnnotation(record).catch(console.error);
      void pushAnnotationToServer(record);
    },
    [activeDoc, annotations],
  );

  const handleSaveNote = useCallback(
    (sentenceIndex: number, note: string) => {
      if (!activeDoc || sentenceIndex < 0 || sentenceIndex >= activeDoc.textChunks.length) return;
      const trimmed = note.trim();
      if (!trimmed) return;
      const existing = annotations.find(
        (a) => a.sentenceIndex === sentenceIndex && a.kind === 'note',
      );
      const now = Date.now();
      const record: AnnotationRecord = existing
        ? { ...existing, note: trimmed, updatedAt: now }
        : {
            id: `ann-${now}-${Math.random().toString(36).slice(2, 8)}`,
            docId: activeDoc.id,
            sentenceIndex,
            kind: 'note',
            note: trimmed,
            sentenceText: activeDoc.textChunks[sentenceIndex] ?? '',
            chapterTitle: findActiveChapter(activeDoc.chapters, sentenceIndex)?.title,
            createdAt: now,
            updatedAt: now,
          };
      setAnnotations((prev) =>
        existing ? prev.map((a) => (a.id === existing.id ? record : a)) : [...prev, record],
      );
      upsertAnnotation(record).catch(console.error);
      void pushAnnotationToServer(record);
    },
    [activeDoc, annotations],
  );

  const handleDeleteAnnotation = useCallback(
    (id: string) => {
      const target = annotations.find((a) => a.id === id);
      const docId = target?.docId ?? activeDocId;
      setAnnotations((prev) => prev.filter((a) => a.id !== id));
      deleteAnnotation(id).catch(console.error);
      if (docId) {
        void deleteAnnotationFromServer(docId, id);
      }
    },
    [annotations, activeDocId],
  );

  /* -------- Audiobook player handoff -------- */
  const handlePlayJob = useCallback(
    (job: JobRecord) => {
      playback.haltPlayback();
      setActiveAudiobookJob(job);
    },
    [playback],
  );

  const handleCloseAudiobookPlayer = useCallback(() => {
    setActiveAudiobookJob(null);
  }, []);

  const prevAudiobookOpenRef = useRef(false);
  const { restoreMediaSession } = playback;
  useEffect(() => {
    const isOpen = activeAudiobookJob !== null;
    if (prevAudiobookOpenRef.current && !isOpen) {
      restoreMediaSession();
    }
    prevAudiobookOpenRef.current = isOpen;
  }, [activeAudiobookJob, restoreMediaSession]);

  /* -------- Full-document & per-chapter audio export -------- */
  const runAudioExport = async (
    chunks: string[],
    exportTitle: string,
    exportFileName: string,
    chapters?: ChapterInfo[],
  ) => {
    if (chunks.length === 0 || browserExporting) return;
    playback.haltPlayback();
    requestNotificationPermissionNonBlocking();
    exportCancelRef.current = false;

    const narration = prepareNarration(chunks, settings.pronunciations, chapters);
    if (canExportOnServer) {
      try {
        const cover = activeDoc?.thumbnail;
        const job = await createTtsJob({
          text: narration.text,
          chapters: narration.chapters.length ? narration.chapters : undefined,
          cover: cover && /^data:image\/(jpeg|png);base64,/.test(cover) && cover.length < 1398100 ? cover : undefined,
          downloadFormat: selectedFormat,
          voice: settings.voice,
          title: exportTitle,
          pdfName: exportFileName,
          engine: serverCaps.fastTts ? settings.exportEngine : 'kokoro',
          speed: settings.speed,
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
      total: chunks.length,
      fraction: 0,
      audioSeconds: 0,
    });
    try {
      await playback.ensureVoiceReady();
      if (exportCancelRef.current) return;
      const result = await exportDocumentAudio({
        textChunks: narration.sentences,
        pdfName: exportFileName,
        voiceId: settings.voice,
        speed: settings.speed,
        onProgress: (p) => setBrowserExportProgress(p),
        isCancelled: () => exportCancelRef.current,
      });
      downloadBlob(result.blob, result.filename);
      if (result.partial && !result.cancelled) {
        alert(
          `Audio generation stopped early${result.error ? ` (${result.error})` : ''}. ` +
            'The downloaded file contains only part of the document.',
        );
      } else if (!result.cancelled) {
        setCompletionToast({
          id: `browser-${Date.now()}`,
          title: exportTitle,
        });
        fireAudioReadyNotification(exportTitle);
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

  const handleGenerateAudio = async () => {
    if (!activeDoc) return;
    await runAudioExport(activeDoc.textChunks, activeDoc.name, activeDoc.name, activeDoc.chapters);
  };

  const handleExportChapter = async (chapter: ChapterInfo) => {
    if (!activeDoc) return;
    const chapterChunks = activeDoc.textChunks.slice(chapter.startIndex, chapter.endIndex);
    if (chapterChunks.length === 0) return;
    const docTitleStem = activeDoc.name.replace(/\.(pdf|epub)$/i, '');
    const chapterTitle = `${docTitleStem} - ${chapter.title}`;
    await runAudioExport(chapterChunks, chapterTitle, `${chapterTitle}.pdf`, [{ ...chapter, startIndex: 0 }]);
  };

  const handleCancelExport = () => {
    exportCancelRef.current = true;
    if (primaryJobId) {
      cancelTtsJob(primaryJobId).catch((err) => console.warn('[jobs] cancel failed', err));
      setPrimaryJobId(null);
    }
  };

  /* -------- Desktop keyboard shortcuts -------- */
  const hasBlockingOverlay = Boolean(
    activeAudiobookJob ||
      pasteModalOpen ||
      showSummaryPanel ||
      chaptersOpen ||
      annotationsOpen,
  );

  useKeyboardShortcuts({
    enabled: Boolean(activeDoc),
    view,
    modalOpen: hasBlockingOverlay,
    onEscape: () => {
      if (activeAudiobookJob) handleCloseAudiobookPlayer();
      else if (pasteModalOpen) setPasteModalOpen(false);
      else if (showSummaryPanel) setShowSummaryPanel(false);
      else if (chaptersOpen) setChaptersOpen(false);
      else if (annotationsOpen) setAnnotationsOpen(false);
      else if (showSearch) setShowSearch(false);
    },
    onTogglePlay: playback.togglePlayPause,
    onPrevSentence: () => playback.stepBy(-1),
    onNextSentence: () => playback.stepBy(1),
    onSpeedDelta: (delta) => updateSettings({ speed: stepSpeed(settings.speed, delta) }),
    onOpenSearch: () => {
      setShowSearch(true);
      window.setTimeout(() => {
        searchInputRef.current?.focus();
      }, 20);
    },
  });

  /* -------- Derived view props -------- */
  const primaryJob = useMemo(
    () => (primaryJobId ? jobs.find((j) => j.id === primaryJobId) ?? null : null),
    [jobs, primaryJobId],
  );
  const serverExporting = primaryJob
    ? primaryJob.status === 'running' || primaryJob.status === 'paused'
    : false;
  const encodingProgress = completionToast && getM4bProgress(completionToast.id);
  const exporting = serverExporting || browserExporting;
  const exportProgress: ExportProgress | null = serverExporting && primaryJob
    ? {
        done: primaryJob.completedCount,
        total: primaryJob.totalSentences,
        fraction: Math.min(1, primaryJob.completedCount / Math.max(1, primaryJob.totalSentences)),
        currentText: primaryJob.sentences[Math.max(0, primaryJob.completedCount - 1)],
        audioSeconds: primaryJob.audioSeconds ?? 0,
        etaSeconds: primaryJob.etaSeconds ?? computeJobEtaSeconds(primaryJob),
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
        accept=".pdf,.epub,application/pdf,application/epub+zip"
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

        {(importStatus || notice || playback.playbackError) && (
          <div role="status" className="mx-4 md:mx-8 my-2 flex items-center gap-3 rounded-2xl bg-secondary-container text-on-secondary-container py-3 px-4 text-sm font-label">
            <span className="flex-1 min-w-0 break-words">{importStatus || notice || playback.playbackError}</span>
            {importStatus ? (
              <button type="button" className="font-semibold" onClick={() => importController.current?.abort()}>Cancel</button>
            ) : notice ? (
              <button type="button" className="font-semibold" onClick={() => setNotice('')}>Dismiss</button>
            ) : (
              <button type="button" className="font-semibold" onClick={playback.togglePlayPause}>Retry</button>
            )}
          </div>
        )}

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
              onOpenPasteModal={() => setPasteModalOpen(true)}
              onPlayJob={handlePlayJob}
              lanUrl={lanUrl}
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
              onOpenPasteModal={() => setPasteModalOpen(true)}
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
              onGenerateAudio={() => void handleGenerateAudio()}
              exporting={exporting}
              exportProgress={exportProgress}
              onCancelExport={handleCancelExport}
              exportEngine={settings.exportEngine}
              formatOptions={formatOptions}
              onExportEngineChange={(e) => updateSettings({ exportEngine: e })}
              serverAvailable={canExportOnServer}
              fastTtsAvailable={canExportOnServer && serverCaps.fastTts}
              mlxGpuAvailable={canExportOnServer && serverCaps.mlxGpu}
              onOpenSummary={() => setShowSummaryPanel(true)}
              autoScroll={settings.autoScroll}
              theme={settings.theme}
              onThemeChange={(theme) => updateSettings({ theme })}
              onExportChapter={(chapter) => void handleExportChapter(chapter)}
              annotations={annotations}
              onToggleBookmark={handleToggleBookmark}
              onSaveHighlight={handleSaveHighlight}
              onSaveNote={handleSaveNote}
              onDeleteAnnotation={handleDeleteAnnotation}
              searchInputRef={searchInputRef}
              showSearch={showSearch}
              onSearchOpenChange={setShowSearch}
              chaptersOpen={chaptersOpen}
              onChaptersOpenChange={setChaptersOpen}
              annotationsOpen={annotationsOpen}
              onAnnotationsOpenChange={setAnnotationsOpen}
              onPlayJob={handlePlayJob}
              lanUrl={lanUrl}
            />
          )}
          {view === 'settings' && (
            <SettingsView
              settings={settings}
              formatOptions={formatOptions}
              ocr={serverCaps.ocr}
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
              fastTtsAvailable={canExportOnServer && serverCaps.fastTts}
              mlxGpuAvailable={serverCaps.mlxGpu}
              onStopBookPlayback={playback.haltPlayback}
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

      {completionToast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-[calc(var(--bottom-nav-h)+var(--safe-bottom)+110px)] lg:bottom-6 right-4 md:right-6 z-40 max-w-[calc(100%-2rem)] sm:max-w-sm rounded-2xl bg-surface-container-lowest text-on-surface shadow-2xl border border-secondary/30 px-4 py-3 flex items-center gap-3"
        >
          <div className="w-9 h-9 rounded-xl bg-secondary-container text-on-secondary-container flex items-center justify-center shrink-0">
            <Icon name="check_circle" className="text-[20px]" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-label text-xs font-bold">
              {encodingProgress != null ? `Encoding M4B · ${encodingProgress}%` : 'Audio ready'}
            </div>
            <div className="font-label text-[11px] text-on-surface-variant truncate">
              {completionToast.title.replace(/\.(pdf|epub)$/i, '')}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {completionToast.job && (
              <button
                type="button"
                onClick={() => {
                  const job = completionToast.job!;
                  setCompletionToast(null);
                  handlePlayJob(job);
                }}
                className="px-3 py-1.5 rounded-full bg-secondary text-on-secondary font-label text-xs font-semibold hover:opacity-95 transition-opacity"
              >
                Play
              </button>
            )}
            <button
              type="button"
              onClick={() => setCompletionToast(null)}
              aria-label="Dismiss notification"
              className="px-2.5 py-1.5 rounded-full bg-surface-container-low hover:bg-surface-container font-label text-xs font-semibold text-on-surface-variant transition-colors"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <BottomNav view={view} onViewChange={setView} />

      <PasteInputModal
        open={pasteModalOpen}
        onClose={() => setPasteModalOpen(false)}
        onImportUrl={handleImportUrl}
        onImportText={handleImportText}
      />

      {activeAudiobookJob && (
        <AudiobookPlayer
          job={activeAudiobookJob}
          onClose={handleCloseAudiobookPlayer}
        />
      )}

      {showSummaryPanel && activeDoc && (
        <SummaryPanel doc={activeDoc} onClose={() => setShowSummaryPanel(false)} />
      )}
    </div>
  );
}
