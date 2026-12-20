import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROBLEMS, prepareVideo, sendFile, servedType, type Problem } from './upload';

vi.mock('$lib/blossomUpload', () => ({ fetchBlossomServers: async () => [] }));
vi.mock('$lib/mediaUpload', () => ({ uploadImage: async () => '' }));

const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../video/fixtures/${name}`, import.meta.url)));
const mp4 = fixture('plain.mp4');
const asFile = (bytes: Uint8Array, name = 'IMG_0001.mp4', type = 'video/mp4') =>
  new File([new Uint8Array(bytes)], name, { type });

/** The same file, saying it lasts this long. */
function lasting(seconds: number): Uint8Array {
  const out = new Uint8Array(mp4);
  const at = Buffer.from(out).indexOf('mvhd') + 4;
  const view = new DataView(out.buffer);
  view.setUint32(at + 16, Math.round(seconds * view.getUint32(at + 12)));
  return out;
}

describe('checking a video before anything is uploaded', () => {
  let requests = 0;
  beforeEach(() => {
    requests = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', () => requests++);
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        constructor() {
          requests++;
        }
      }
    );
  });
  afterEach(() => {
    expect(requests).toBe(0);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('takes an MP4 and a MOV', async () => {
    expect(await prepareVideo(asFile(mp4))).toMatchObject({ duration: 1, dim: { w: 64, h: 96 } });
    const mov = await prepareVideo(
      asFile(fixture('gps-track.mov'), 'Home 5 May.MOV', 'video/quicktime')
    );
    expect(mov.file.type).toBe('video/quicktime');
    expect(mov.file.name).toBe('bite.mov');
    expect(await mov.file.text()).not.toContain('40.6892');
  });
  it('60 seconds is fine', async () => {
    expect((await prepareVideo(asFile(lasting(60)))).duration).toBe(60);
  });

  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...Array(60).fill(1)]);
  const huge = asFile(mp4);
  Object.defineProperty(huge, 'size', { value: 51 * 1024 * 1024 });
  const cases: [string, File, Problem][] = [
    ['61 seconds', asFile(lasting(61)), 'length'],
    ['51 MB', huge, 'size'],
    ['WebM', asFile(webm, 'a.webm', 'video/webm'), 'type'],
    ['WebM named .mp4', asFile(webm), 'type'],
    ['a picture', asFile(mp4, 'a.jpg', 'image/jpeg'), 'type'],
    ['a damaged file', asFile(mp4.slice(0, 900)), 'location'],
    ['an empty file', asFile(new Uint8Array()), 'location'],
    ['a length nobody can read', asFile(lasting(0)), 'unreadable']
  ];
  for (const [name, file, problem] of cases) {
    it(`refuses ${name}`, async () => {
      await expect(prepareVideo(file, async () => undefined)).rejects.toThrow(PROBLEMS[problem]);
    });
  }
  it('asks the player when the file does not say, and holds it to the limit', async () => {
    expect((await prepareVideo(asFile(lasting(0)), async () => 9)).duration).toBe(9);
    await expect(prepareVideo(asFile(lasting(0)), async () => 90)).rejects.toThrow(PROBLEMS.length);
  });
});

it('says what type the server serves, not what was sent', () => {
  const sent = 'video/quicktime';
  const at = (url: string, type?: string) =>
    servedType({ url: `https://v.example/${url}`, type }, sent);
  expect(at('a.mp4')).toBe('video/mp4');
  expect(at('a.mov')).toBe('video/quicktime');
  expect(at('a', 'video/mp4')).toBe('video/mp4');
  expect(at('a.mp4', 'video')).toBe('video/mp4');
  expect(at('a')).toBe(sent);
});

describe('sending', () => {
  let xhr: any;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        upload: any = {};
        status = 200;
        responseText = '{"url":"https://v.example/a.mp4"}';
        constructor() {
          xhr = this;
        }
        open() {}
        setRequestHeader() {}
        send() {}
        abort() {
          (this as any).onabort();
        }
      }
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const start = (signal = new AbortController().signal) => {
    const seen: number[] = [];
    const sent = sendFile(
      'PUT',
      'https://v.example',
      asFile(mp4),
      {},
      { signal, onProgress: (p) => seen.push(p) }
    );
    let outcome = 'waiting';
    sent.then(
      () => (outcome = 'sent'),
      (e) => (outcome = e.message)
    );
    return { seen, outcome: () => outcome };
  };

  it('a slow upload that keeps moving is never cut off', async () => {
    const it = start();
    for (let i = 1; i <= 10; i++) {
      await vi.advanceTimersByTimeAsync(25_000);
      xhr.upload.onprogress({ lengthComputable: true, loaded: i, total: 10 });
    }
    expect(it.outcome()).toBe('waiting');
    expect(it.seen.at(-1)).toBe(1);
    xhr.upload.onload();
    await vi.advanceTimersByTimeAsync(60_000);
    xhr.onload();
    await vi.advanceTimersByTimeAsync(0);
    expect(it.outcome()).toBe('sent');
  });
  it('one that stops moving is stopped after 30 seconds', async () => {
    const it = start();
    await vi.advanceTimersByTimeAsync(20_000);
    xhr.upload.onprogress({ lengthComputable: true, loaded: 1, total: 10 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(it.outcome()).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(it.outcome()).toBe('the upload stopped moving');
  });
  it('can be cancelled', async () => {
    const stop = new AbortController();
    const it = start(stop.signal);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(it.outcome()).toBe('stopped');
  });
});
