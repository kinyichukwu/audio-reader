/**
 * PWA install helpers.
 *
 * Why this matters for audio:
 *   • On iOS, an installed PWA runs in its own WebKit process — AudioContext
 *     keeps playing after screen lock (with MediaSession), unlike Safari
 *     tabs which pause after a few seconds.
 *   • On Android, installed PWAs promote lock-screen media controls and
 *     survive aggressive tab memory reclamation.
 *
 * The flow:
 *   1. Capture `beforeinstallprompt` on Android/Chrome so we can fire a
 *      native install dialog from a user gesture later.
 *   2. Detect iOS Safari and surface an inline "Share → Add to Home Screen"
 *      hint, since Apple offers no programmatic install.
 *   3. Hide everything once already running in standalone mode.
 */

export type InstallPlatform = 'android' | 'ios' | 'desktop' | 'unsupported';

export interface InstallState {
  /** Already running as an installed PWA — nothing to prompt. */
  isStandalone: boolean;
  /** User is on a mobile device (iOS/Android) and could benefit from install. */
  isMobile: boolean;
  platform: InstallPlatform;
  /** Android/Chrome captured a native install event — call `triggerInstall`. */
  nativePromptAvailable: boolean;
  /**
   * Fire the captured native `beforeinstallprompt` dialog. Returns the
   * outcome, or null if no prompt was captured. Must be called from a
   * user-gesture handler.
   */
  triggerInstall: () => Promise<'accepted' | 'dismissed' | null>;
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const isIOS = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  // iPadOS 13+ reports as Mac — disambiguate via touch support.
  const isIpadOS = ua.includes('Macintosh') && 'ontouchend' in document;
  return /iP(ad|hone|od)/.test(ua) || isIpadOS;
};

const isAndroid = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
};

const detectPlatform = (): InstallPlatform => {
  if (isIOS()) return 'ios';
  if (isAndroid()) return 'android';
  if (typeof window !== 'undefined') return 'desktop';
  return 'unsupported';
};

const detectStandalone = (): boolean => {
  if (typeof window === 'undefined') return false;
  // Standard — both iOS 16.4+ and Android
  if (window.matchMedia('(display-mode: standalone)').matches) return true;
  // Legacy iOS
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return true;
  return false;
};

/**
 * Subscribe to install-ability changes. The returned unsubscribe clears
 * the captured prompt and removes listeners.
 *
 * The React binding lives in App.tsx; this function is intentionally
 * framework-agnostic so it can be reused / tested.
 */
export function watchInstallState(onChange: (state: InstallState) => void): () => void {
  let deferredPrompt: BeforeInstallPromptEvent | null = null;
  const platform = detectPlatform();
  const isMobile = platform === 'ios' || platform === 'android';

  const emit = () => {
    onChange({
      platform,
      isMobile,
      isStandalone: detectStandalone(),
      nativePromptAvailable: deferredPrompt !== null,
      triggerInstall: async () => {
        if (!deferredPrompt) return null;
        const p = deferredPrompt;
        deferredPrompt = null; // single-use — Chrome won't fire again
        await p.prompt();
        const { outcome } = await p.userChoice;
        emit();
        return outcome;
      },
    });
  };

  const onBeforeInstall = (e: Event) => {
    e.preventDefault(); // stop the browser's own toast
    deferredPrompt = e as BeforeInstallPromptEvent;
    emit();
  };

  const onInstalled = () => {
    deferredPrompt = null;
    emit();
  };

  const mq = window.matchMedia?.('(display-mode: standalone)');
  const onDisplayModeChange = () => emit();

  window.addEventListener('beforeinstallprompt', onBeforeInstall);
  window.addEventListener('appinstalled', onInstalled);
  mq?.addEventListener?.('change', onDisplayModeChange);

  // Initial emission so the UI has a state to render immediately
  emit();

  return () => {
    window.removeEventListener('beforeinstallprompt', onBeforeInstall);
    window.removeEventListener('appinstalled', onInstalled);
    mq?.removeEventListener?.('change', onDisplayModeChange);
  };
}
