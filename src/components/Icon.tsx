import type { FC } from 'react';
import {
  ArrowLeft, ArrowRight, AudioLines, BookMarked, BookOpen, BookOpenText, Bookmark,
  Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleAlert, CircleCheck,
  CircleHelp, CirclePlay, CirclePlus, ClipboardPaste, CloudDownload, CloudUpload, Copy,
  Download, FileDown, FilePlus2, FileText, FileUp, Globe, Headphones, Highlighter,
  Hourglass, LayoutDashboard, LibraryBig, Lightbulb, Link, ListMusic, LoaderCircle,
  Lock, Moon, MoonStar, Network, Newspaper, NotebookPen, Pause, Pencil, Play, RefreshCw,
  RotateCcw, RotateCw, Rss, Search, Settings, Share, SkipBack, SkipForward, Smartphone,
  Sparkles, Speech, Square, StickyNote, Sun, TableOfContents, Trash2, Upload, Volume2,
  X, type LucideIcon,
} from 'lucide-react';

// Static imports keep the controls available offline and tree-shake unused icons.
const symbols: Record<string, LucideIcon> = {
  add_circle: CirclePlus,
  arrow_back: ArrowLeft,
  arrow_forward: ArrowRight,
  article: Newspaper,
  auto_awesome: Sparkles,
  auto_stories: BookOpenText,
  bedtime: MoonStar,
  bookmark: Bookmark,
  bookmark_border: Bookmark,
  bookmarks: BookMarked,
  check: Check,
  check_circle: CircleCheck,
  chevron_left: ChevronLeft,
  chevron_right: ChevronRight,
  close: X,
  cloud_download: CloudDownload,
  cloud_upload: CloudUpload,
  content_copy: Copy,
  content_paste: ClipboardPaste,
  dark_mode: Moon,
  dashboard: LayoutDashboard,
  delete_outline: Trash2,
  download: Download,
  download_for_offline: FileDown,
  downloading: Download,
  edit: Pencil,
  edit_note: NotebookPen,
  error_outline: CircleAlert,
  expand_less: ChevronUp,
  expand_more: ChevronDown,
  forward_10: RotateCw,
  graphic_eq: AudioLines,
  headphones: Headphones,
  hourglass_top: Hourglass,
  hub: Network,
  ink_highlighter: Highlighter,
  install_mobile: Smartphone,
  ios_share: Share,
  keyboard_arrow_down: ChevronDown,
  keyboard_arrow_up: ChevronUp,
  language: Globe,
  library_books: LibraryBig,
  light_mode: Sun,
  lightbulb: Lightbulb,
  link: Link,
  lock: Lock,
  menu_book: BookOpen,
  pause: Pause,
  picture_as_pdf: FileText,
  play_arrow: Play,
  play_circle: CirclePlay,
  post_add: FilePlus2,
  progress_activity: LoaderCircle,
  queue_music: ListMusic,
  record_voice_over: Speech,
  refresh: RefreshCw,
  replay_10: RotateCcw,
  restart_alt: RotateCcw,
  rss_feed: Rss,
  search: Search,
  settings: Settings,
  skip_next: SkipForward,
  skip_previous: SkipBack,
  sticky_note_2: StickyNote,
  stop: Square,
  toc: TableOfContents,
  upload: Upload,
  upload_file: FileUp,
  volume_up: Volume2,
};

const filled = new Set(['play_arrow', 'pause', 'skip_next', 'skip_previous', 'stop', 'bookmark']);

export const Icon: FC<{ name: string; className?: string }> = ({ name, className = '' }) => {
  const Glyph = symbols[name] ?? CircleHelp;
  return (
    <Glyph
      aria-hidden="true"
      size="1em"
      className={`inline-block shrink-0 align-middle ${className}`}
      strokeWidth={filled.has(name) ? 1.5 : 2}
      fill={filled.has(name) ? 'currentColor' : 'none'}
    />
  );
};
