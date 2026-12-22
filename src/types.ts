/**
 * src/types.ts — Shared UI types, constants, and formatting helpers.
 */

import { DEFAULT_VOICE_ID, KOKORO_VOICES, type TTSBackendMode } from './tts';
import type { JobEngine } from './jobs';
import type { DocumentRecord } from './library';

export type ViewName = 'dashboard' | 'library' | 'reader' | 'settings';

export type Document = DocumentRecord;

export interface VoiceOption {
  id: string;
  name: string;
  description: string;
  tier?: 'Premium';
}

export interface Settings {
  voice: string;
  speed: number;
  highlightColor: string;
  autoScroll: boolean;
  preferredFormat: 'wav' | 'mp3';
  ttsBackend: TTSBackendMode;
  exportEngine: JobEngine;
}

export interface ServerCapabilities {
  available: boolean;
  fastTts: boolean;
  mlxGpu: boolean;
  ffmpeg: boolean;
}

export const VOICES: VoiceOption[] = KOKORO_VOICES.map((v) => ({
  id: v.id,
  name: v.name,
  description: v.description,
  tier: v.tier,
}));

export const HIGHLIGHT_SWATCHES = [
  { value: 'rgba(248,160,16,0.28)', label: 'Amber' },
  { value: 'rgba(0,91,196,0.18)', label: 'Blue' },
  { value: 'rgba(118,179,90,0.22)', label: 'Sage' },
  { value: 'rgba(218,135,199,0.22)', label: 'Rose' },
  { value: 'rgba(176,177,188,0.30)', label: 'Stone' },
] as const;

export const DEFAULT_SETTINGS: Settings = {
  voice: DEFAULT_VOICE_ID,
  speed: 1,
  highlightColor: 'rgba(248,160,16,0.28)',
  autoScroll: true,
  preferredFormat: 'mp3',
  ttsBackend: 'auto',
  exportEngine: 'kokoro',
};

export const NAV_ITEMS: Array<{ id: ViewName; label: string; icon: string }> = [
  { id: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
  { id: 'library', label: 'Library', icon: 'library_books' },
  { id: 'reader', label: 'Reader', icon: 'menu_book' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

export const SPEED_PRESETS = [1, 1.25, 1.5, 2] as const;

export function formatRelative(ts: number): string {
  const diff = (Date.now() - ts) / 1000;
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return `${Math.floor(diff / 86400)} d ago`;
}

export function estimateMinutes(totalSentences: number, fromIndex: number, speed: number): number {
  const remaining = Math.max(0, totalSentences - fromIndex);
  // ~6s per sentence average at 1x
  const seconds = (remaining * 6) / Math.max(speed, 0.5);
  return Math.max(1, Math.round(seconds / 60));
}
