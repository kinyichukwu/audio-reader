import React, { useState } from 'react';
import type { InstallState } from '../install';
import { Icon } from './Icon';

export const InstallPromptCard: React.FC<{
  install: InstallState | null;
  dismissed: boolean;
  onDismiss: () => void;
}> = ({ install, dismissed, onDismiss }) => {
  const [installing, setInstalling] = useState(false);
  if (!install) return null;
  if (install.isStandalone) return null;
  if (!install.isMobile) return null;
  if (dismissed && !install.nativePromptAvailable) return null;

  const isIOS = install.platform === 'ios';

  const handleInstall = async () => {
    if (!install.nativePromptAvailable) return;
    setInstalling(true);
    try {
      await install.triggerInstall();
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div className="rounded-2xl p-5 md:p-6 bg-primary-container/70 border border-primary/20 relative">
      <button
        onClick={onDismiss}
        aria-label="Dismiss install prompt"
        className="absolute top-3 right-3 w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container-lowest/60 transition-colors"
      >
        <Icon name="close" className="text-[18px]" />
      </button>
      <div className="flex items-start gap-3 pr-8">
        <div className="w-10 h-10 rounded-2xl bg-primary/20 text-primary flex items-center justify-center shrink-0">
          <Icon name="install_mobile" className="text-[22px]" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-base md:text-lg font-headline font-semibold">
            Install for the best audio
          </h3>
          <p className="text-sm text-on-surface-variant mt-1 leading-relaxed">
            {isIOS
              ? 'Installed as a Home Screen app, audio keeps playing when your screen locks and lock-screen controls appear. Tap Share, then choose “Add to Home Screen.”'
              : 'Installed, the app gets lock-screen media controls and keeps playing audio in the background. Much better than a browser tab for audiobook-style listening.'}
          </p>
          {isIOS ? (
            <div className="mt-3 flex items-center gap-2 text-xs font-label text-on-surface-variant">
              <span className="px-2 py-1 rounded-full bg-surface-container-lowest/70 flex items-center gap-1.5">
                <Icon name="ios_share" className="text-[14px]" />
                Share
              </span>
              <Icon name="arrow_forward" className="text-[14px]" />
              <span className="px-2 py-1 rounded-full bg-surface-container-lowest/70">
                Add to Home Screen
              </span>
            </div>
          ) : install.nativePromptAvailable ? (
            <button
              onClick={handleInstall}
              disabled={installing}
              className="mt-3 px-4 py-2 bg-primary text-on-primary rounded-full font-label text-sm font-semibold flex items-center gap-2 hover:scale-[.98] transition-transform disabled:opacity-60"
            >
              <Icon name="download" className="text-[18px]" />
              {installing ? 'Installing…' : 'Install App'}
            </button>
          ) : (
            <p className="mt-2 text-xs text-on-surface-variant">
              In Chrome&apos;s menu (⋮), choose <b>Add to Home screen</b>.
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
