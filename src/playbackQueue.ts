import { splitLongPassage } from './narration';
import type { PlayHandle, WebAudioPlayer } from './player';

export interface PlaybackPosition {
  index: number;
  part: number;
  offset: number;
}

interface QueueOptions {
  player: WebAudioPlayer;
  chunks: string[];
  start: PlaybackPosition;
  pronounce: (text: string) => string;
  load: (text: string, signal: AbortSignal) => Promise<AudioBuffer>;
  parallel: boolean;
  onStart: (index: number) => void;
  onWaiting: () => void;
  onListened: (seconds: number) => void;
  onError: (error: unknown, position: PlaybackPosition) => void;
  onEnd: () => void;
}

// Produce only the next few requests, even for a book with thousands of pages.
function* passages({ chunks, start, pronounce }: QueueOptions) {
  for (let index = start.index; index < chunks.length; index++) {
    const pieces = splitLongPassage(pronounce(chunks[index]));
    const first = index === start.index ? start.part : 0;
    for (let part = first; part < pieces.length; part++) {
      const offset = index === start.index && part === first ? start.offset : 0;
      yield { index, part, offset, text: pieces[part] };
    }
  }
}

/** Load concurrently on a server, schedule strictly in order on the audio clock.
 * The end callback advances the highlight. It never starts the next source.
 */
export function queueNarration(opts: QueueOptions) {
  const controller = new AbortController();
  const { signal } = controller;
  const iterator = passages(opts);
  const pending: Array<{
    position: PlaybackPosition;
    buffer: Promise<{ value: AudioBuffer } | { error: unknown }>;
  }> = [];
  const scheduled: Array<{ position: PlaybackPosition; handle: PlayHandle }> = [];
  let exhausted = false;
  let scheduling = false;
  let failure: { error: unknown; position: PlaybackPosition } | undefined;

  const announce = () => {
    if (signal.aborted) return;
    if (scheduled.length) opts.onStart(scheduled[0].position.index);
    else if (failure) opts.onError(failure.error, failure.position);
    else if (exhausted && !pending.length) opts.onEnd();
    else opts.onWaiting();
  };

  const ended = () => {
    if (signal.aborted) return;
    const finished = scheduled.shift();
    if (finished) opts.onListened(finished.handle.position() - finished.position.offset);
    announce();
    if (!exhausted || pending.length) void fill();
  };

  async function fill() {
    if (scheduling || failure || signal.aborted) return;
    scheduling = true;
    try {
      while (!signal.aborted && scheduled.length < 3) {
        while (!exhausted && pending.length + scheduled.length < 3) {
          const next = iterator.next();
          if (next.done) {
            exhausted = true;
            break;
          }
          const { text, ...position } = next.value;
          // Capture failures immediately, but play all preceding audio first.
          const buffer = opts.load(text, signal).then(value => ({ value }), error => ({ error }));
          pending.push({ position, buffer });
          if (!opts.parallel) break;
        }
        if (!pending.length) {
          if (!scheduled.length) announce();
          break;
        }
        const { position, buffer } = pending[0];
        try {
          const result = await buffer;
          if (signal.aborted) return;
          if ('error' in result) throw result.error;
          const handle = await opts.player.play(result.value, ended, position.offset, signal);
          if (signal.aborted) {
            handle.stop();
            return;
          }
          pending.shift();
          scheduled.push({ position, handle });
          if (scheduled.length === 1) announce();
        } catch (error) {
          failure = { error, position };
          if (!scheduled.length) announce();
          break;
        }
      }
    } finally {
      scheduling = false;
    }
  }

  void fill();
  return {
    stop(): PlaybackPosition | undefined {
      if (signal.aborted) return;
      controller.abort();
      // Audio continues even when a busy main thread delays the ended event.
      while (scheduled.length && scheduled[0].handle.endTime <= opts.player.currentTime) {
        const finished = scheduled.shift()!;
        opts.onListened(finished.handle.position() - finished.position.offset);
      }
      const current = scheduled[0];
      const offset = current?.handle.position();
      opts.player.stopAll();
      if (current && offset !== undefined) {
        opts.onListened(offset - current.position.offset);
        return { ...current.position, offset };
      }
      if (pending.length) return pending[0].position;
      if (!exhausted) {
        const next = iterator.next();
        if (!next.done) {
          const { index, part, offset } = next.value;
          return { index, part, offset };
        }
      }
    },
  };
}
