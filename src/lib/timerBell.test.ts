import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimerBell } from './timerBell';

const DURATION_S = 28.8;

function fakeContext() {
  const makeSource = () => ({
    loop: false,
    start: vi.fn(),
    stop: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn()
  });
  const sources: ReturnType<typeof makeSource>[] = [];
  const context = {
    destination: {},
    decodeAudioData: vi.fn(async () => ({ duration: DURATION_S })),
    createBufferSource: () => {
      const source = makeSource();
      sources.push(source);
      return source;
    }
  };
  return { context: context as unknown as AudioContext, sources, decode: context.decodeAudioData };
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(new ArrayBuffer(8)));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TimerBell', () => {
  it('rings for two plays, then stops', async () => {
    const { context, sources } = fakeContext();
    await new TimerBell().ring(context);
    expect(sources).toHaveLength(1);
    expect(sources[0].start).toHaveBeenCalledOnce();
    expect(sources[0].loop).toBe(true);

    vi.advanceTimersByTime(DURATION_S * 2 * 1000 - 100);
    expect(sources[0].stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(sources[0].stop).toHaveBeenCalledOnce();
  });

  it('stops when asked', async () => {
    const { context, sources } = fakeContext();
    const bell = new TimerBell();
    await bell.ring(context);
    bell.stop();
    expect(sources[0].stop).toHaveBeenCalledOnce();
  });

  it('stays quiet when stopped before the sound has loaded', async () => {
    const { context, sources } = fakeContext();
    const bell = new TimerBell();
    const ringing = bell.ring(context);
    bell.stop();
    await ringing;
    expect(sources).toHaveLength(0);
  });

  it('replaces the ring when a second timer ends, and gives it the full time', async () => {
    const { context, sources } = fakeContext();
    const bell = new TimerBell();
    await bell.ring(context);
    vi.advanceTimersByTime(40_000);
    await bell.ring(context);
    expect(sources[0].stop).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(40_000);
    expect(sources[1].stop).not.toHaveBeenCalled();
  });

  it('fetches and decodes the sound once', async () => {
    const { context, decode } = fakeContext();
    const bell = new TimerBell();
    await bell.load();
    await bell.ring(context);
    await bell.ring(context);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(decode).toHaveBeenCalledOnce();
  });

  it('rejects when the sound cannot load, and tries again next time', async () => {
    const { context, sources } = fakeContext();
    const bell = new TimerBell();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    await expect(bell.ring(context)).rejects.toThrow('offline');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(bell.ring(context)).rejects.toThrow('404');
    await bell.ring(context);
    expect(sources).toHaveLength(1);
  });
});
