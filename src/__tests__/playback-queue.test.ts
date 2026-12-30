import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebAudioPlayer } from '../player';
import { queueNarration } from '../playbackQueue';

class Source {
  buffer?: AudioBuffer;
  playbackRate = { value: 0 };
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
  onended: (() => void) | null = null;
}
class Context {
  currentTime = 1;
  state = 'running';
  nodes: Source[] = [];
  createGain = () => ({ gain: { value: 1 }, connect: vi.fn() });
  createBufferSource = () => {
    const node = new Source();
    this.nodes.push(node);
    return node;
  };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const audio = (duration: number) => ({ duration }) as AudioBuffer;
const setup = (chunks = ['1', '2', '3', '4']) => {
  const ctx = new Context();
  vi.stubGlobal('AudioContext', class { constructor() { return ctx; } });
  const player = new WebAudioPlayer();
  const options = {
    player, chunks, start: { index: 0, part: 0, offset: 0 },
    load: vi.fn(async (text: string) => audio(Number(text))),
    pronounce: (s: string) => s, parallel: true,
    onStart: vi.fn(), onWaiting: vi.fn(), onEnd: vi.fn(), onError: vi.fn(), onListened: vi.fn(),
  };
  return { ctx, options };
};

afterEach(() => vi.unstubAllGlobals());

describe('live speech scheduling', () => {
  it('pre-schedules adjacent sources on the audio clock and highlights only audible text', async () => {
    const { ctx, options } = setup();
    queueNarration(options);
    await tick();
    expect(ctx.nodes.map(node => node.start.mock.calls[0])).toEqual([[1, 0], [2, 0], [4, 0]]);
    expect(options.load).toHaveBeenCalledTimes(3);
    expect(options.onStart.mock.calls).toEqual([[0]]);
    for (const [i, endTime] of [2, 4, 7, 11].entries()) {
      ctx.currentTime = endTime;
      ctx.nodes[i].onended?.();
      await tick();
    }
    expect(ctx.nodes[3].start).toHaveBeenCalledWith(7, 0);
    expect(options.onStart.mock.calls).toEqual([[0], [1], [2], [3]]);
    expect(options.onEnd).toHaveBeenCalledOnce();
    expect(options.onListened.mock.calls).toEqual([[1], [2], [3], [4]]);
  });

  it('resumes at the audible offset even if the previous ended event is delayed', async () => {
    const { ctx, options } = setup();
    const queue = queueNarration(options);
    await tick();
    ctx.currentTime = 2.75;
    const saved = queue.stop();
    expect(saved).toEqual({ index: 1, offset: 0.75, part: 0 });
    expect(options.onListened.mock.calls).toEqual([[1], [0.75]]);
    expect(ctx.nodes.every(node => node.stop.mock.calls.length === 1)).toBe(true);
    queueNarration({ ...options, start: saved! });
    await tick();
    expect(ctx.nodes[3].start).toHaveBeenCalledWith(2.75, 0.75);
    expect(ctx.nodes[4].start).toHaveBeenCalledWith(4, 0);
  });

  it('retains order despite out-of-order loads, and stops late loads on seek', async () => {
    const { ctx, options } = setup();
    let resolve!: (a: AudioBuffer) => void;
    options.load.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const queue = queueNarration(options);
    await tick();
    expect(ctx.nodes).toHaveLength(0);
    queue.stop();
    resolve(audio(1));
    await tick();
    expect(ctx.nodes).toHaveLength(0);
    expect(options.onStart).not.toHaveBeenCalled();
  });

  it('finishes playable audio before surfacing a failed prefetch with its exact retry point', async () => {
    const { ctx, options } = setup(['x'.repeat(600)]);
    const failure = new Error('unavailable');
    options.load.mockResolvedValueOnce(audio(1)).mockRejectedValueOnce(failure);
    queueNarration(options);
    await tick();
    expect(options.onError).not.toHaveBeenCalled();
    ctx.currentTime = 2;
    ctx.nodes[0].onended?.();
    expect(options.onError).toHaveBeenCalledWith(failure, { index: 0, part: 1, offset: 0 });
    expect(options.onEnd).not.toHaveBeenCalled();
  });
});
