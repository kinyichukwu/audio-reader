/**
 * src/hooks/useKeyboardShortcuts.ts — Desktop keyboard shortcuts for ReaderView
 * and Escape dismissal for active modals, drawers, and search.
 */

import { useEffect, useRef } from 'react';
import type { ViewName } from '../types';

export interface UseKeyboardShortcutsOptions {
  enabled?: boolean;
  view: ViewName;
  modalOpen?: boolean;
  onEscape?: () => void;
  onTogglePlay: () => void;
  onPrevSentence: () => void;
  onNextSentence: () => void;
  onSpeedDelta: (delta: number) => void;
  onOpenSearch: () => void;
}

/** Step playback speed by `delta`, clamped to `[0.5, 2.5]` with 0.01 precision. */
export function stepSpeed(current: number, delta: number): number {
  const base = Number.isFinite(current) ? current : 1;
  const stepDelta = Number.isFinite(delta) ? delta : 0;
  const next = Math.round((base + stepDelta) * 100) / 100;
  return Math.min(2.5, Math.max(0.5, next));
}

function isEditableElement(target: EventTarget | Element | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as Partial<HTMLElement>;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return Boolean(el.isContentEditable);
}

export function useKeyboardShortcuts(options: UseKeyboardShortcutsOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const opts = optionsRef.current;

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        opts.onEscape?.();
        return;
      }

      const enabled = opts.enabled ?? true;
      if (!enabled || opts.view !== 'reader' || opts.modalOpen) return;

      if (isEditableElement(document.activeElement) || isEditableElement(e.target)) {
        return;
      }

      if (e.key === ' ') {
        if (e.repeat) return;
        e.preventDefault();
        opts.onTogglePlay();
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        opts.onPrevSentence();
        return;
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        opts.onNextSentence();
        return;
      }

      if (e.key === '[') {
        e.preventDefault();
        opts.onSpeedDelta(-0.25);
        return;
      }

      if (e.key === ']') {
        e.preventDefault();
        opts.onSpeedDelta(0.25);
        return;
      }

      if (e.key === '/') {
        e.preventDefault();
        opts.onOpenSearch();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
