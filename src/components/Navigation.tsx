import React from 'react';
import { Icon } from './Icon';
import { NAV_ITEMS, type Document, type ViewName } from '../types';

export const Sidebar: React.FC<{
  view: ViewName;
  onViewChange: (v: ViewName) => void;
  onUpload: () => void;
  uploadBusy: boolean;
}> = ({ view, onViewChange, onUpload, uploadBusy }) => (
  <aside className="hidden md:flex w-64 shrink-0 h-screen sticky top-0 bg-surface-container-low flex-col py-6 px-4">
    <div className="mb-10 px-2">
      <h1 className="text-xl font-bold tracking-tight font-headline text-on-surface">
        Auditory Architect
      </h1>
      <p className="text-xs text-on-surface-variant font-label mt-0.5">Digital Curator</p>
    </div>
    <nav className="flex-1 space-y-1">
      {NAV_ITEMS.map((item) => {
        const active = view === item.id;
        return (
          <button
            key={item.id}
            onClick={() => onViewChange(item.id)}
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
        onClick={onUpload}
        disabled={uploadBusy}
        aria-label="Upload PDF or EPUB"
        title="Upload PDF or EPUB"
        className="w-full py-3 bg-primary-gradient text-on-primary rounded-full font-semibold font-label shadow-ambient hover:scale-[.98] active:scale-[.96] transition-transform disabled:opacity-60 flex items-center justify-center gap-2"
      >
        <Icon name="upload" className="text-[18px]" />
        {uploadBusy ? 'Processing…' : 'Upload PDF / EPUB'}
      </button>
    </div>
  </aside>
);

export const TopBar: React.FC<{
  view: ViewName;
  activeDoc: Document | null;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onBackToLibrary: () => void;
  onUpload: () => void;
  uploadBusy: boolean;
  onSummarize: () => void;
}> = ({
  view,
  activeDoc,
  searchQuery,
  onSearchChange,
  onBackToLibrary,
  onUpload,
  uploadBusy,
  onSummarize,
}) => (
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
        <span className="hidden md:inline font-label text-sm font-medium text-on-surface">
          {view === 'dashboard' && 'Dashboard'}
          {view === 'library' && 'Library'}
          {view === 'settings' && 'Settings'}
        </span>
      </>
    )}

    <div className="flex-1" />

    {view !== 'settings' && (
      <div className="hidden md:flex items-center gap-2 bg-surface-container-low rounded-full px-4 py-2 w-72">
        <Icon name="search" className="text-[18px] text-on-surface-variant" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="Search library…"
          aria-label="Search library"
          className="bg-transparent outline-none text-sm flex-1 font-label placeholder:text-on-surface-variant"
        />
        {searchQuery && (
          <button
            onClick={() => onSearchChange('')}
            aria-label="Clear search"
            className="text-on-surface-variant hover:text-on-surface flex items-center"
          >
            <Icon name="close" className="text-[16px]" />
          </button>
        )}
      </div>
    )}

    <button
      onClick={onUpload}
      disabled={uploadBusy}
      aria-label="Upload PDF or EPUB"
      title="Upload PDF or EPUB"
      className="md:hidden w-10 h-10 rounded-full bg-primary-gradient text-on-primary flex items-center justify-center shadow-ambient active:scale-95 transition-transform disabled:opacity-60"
    >
      <Icon name={uploadBusy ? 'hourglass_top' : 'upload'} className="text-[20px]" />
    </button>

    {view === 'reader' && activeDoc && (
      <button
        onClick={onSummarize}
        aria-label="Key Passages"
        title="Key Passages"
        className="w-9 h-9 rounded-full bg-surface-container-low flex items-center justify-center text-on-surface-variant hover:bg-secondary-container hover:text-secondary transition-colors"
      >
        <Icon name="auto_awesome" className="text-[20px]" />
      </button>
    )}
  </header>
);

export const BottomNav: React.FC<{
  view: ViewName;
  onViewChange: (v: ViewName) => void;
}> = ({ view, onViewChange }) => (
  <nav
    className="md:hidden fixed bottom-0 left-0 right-0 bg-surface-container-low/95 backdrop-blur-lg z-40 safe-bottom"
    role="navigation"
    style={{ height: 'calc(var(--bottom-nav-h) + var(--safe-bottom))' }}
  >
    <div className="h-[var(--bottom-nav-h)] flex items-stretch">
      {NAV_ITEMS.map((item) => {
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
