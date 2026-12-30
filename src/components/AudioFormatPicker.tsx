import type { AudioFormat } from '../jobs';

export interface FormatOptions {
  formats: AudioFormat[];
  selected: AudioFormat;
  onSelect: (format: AudioFormat) => void;
}

export function AudioFormatPicker({ formats, selected, onSelect }: FormatOptions) {
  return (
    <div className="space-y-2">
      <div role="group" aria-label="Download format" className="flex bg-surface-container-lowest rounded-full p-1">
        {formats.map(format => (
          <button
            type="button"
            key={format}
            aria-pressed={selected === format}
            onClick={() => onSelect(format)}
            className={`flex-1 py-2 rounded-full font-label text-xs font-semibold transition-colors ${
              selected === format
                ? 'bg-secondary text-on-secondary'
                : 'text-on-surface-variant hover:bg-surface-container'
            }`}
          >
            {format.toUpperCase()}
          </button>
        ))}
      </div>
      <p className="text-xs text-on-surface-variant leading-relaxed">
        {selected === 'm4b'
          ? 'Audiobook with chapter markers and cover art when available.'
          : selected === 'wav'
            ? 'Uncompressed audio. Allow about 170 MB per hour.'
            : 'Compact audio for phones and most music players.'}
      </p>
    </div>
  );
}
