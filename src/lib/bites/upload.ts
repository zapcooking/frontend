/**
 * Getting a Bite's video ready and uploading it, with progress.
 *
 * `uploadVideo` (mediaUpload.ts) can't be used: fetch doesn't report upload
 * progress, it stops a Blossom upload after 30 seconds in total, and it lets a
 * video through when its length can't be read. The servers are the same: the
 * creator's own Blossom servers first, then nostr.build.
 */
import { NDKEvent } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import { fetchBlossomServers } from '$lib/blossomUpload';
import { uploadImage } from '$lib/mediaUpload';
import { cleanMp4, looksLikeMp4 } from '$lib/video/cleanMp4';
import type { UploadedVideo } from './draft';
import { MAX_SECONDS, tooLong } from './rules';

const MAX_BYTES = 50 * 1024 * 1024;
const NOSTR_BUILD = 'https://nostr.build/api/v2/upload/files';
/** Give up when nothing has moved for this long, however slow the rest was. */
const STALL_MS = 30_000;
/** Once it's all sent, the server may take a while to process it. */
const ANSWER_MS = 120_000;
const SIGN_MS = 60_000;
const POSTER_MS = 30_000;
/** To load the clip, play it and take the still. play() may never answer. */
const STILL_MS = 10_000;
const LEAVING_MS = 1000;
const POSTER_EDGE = 720;

export const PROBLEMS = {
  type: 'Bites can be MP4 or MOV videos. Try another one.',
  size: 'Bites can be up to 50 MB. Try a smaller video.',
  length: `Bites can be up to ${MAX_SECONDS} seconds. Try a shorter video.`,
  unreadable: "We couldn't read how long this video is. Try another one.",
  location:
    "We couldn't remove location data from this video, so it wasn't uploaded. Try another video."
} as const;
export type Problem = keyof typeof PROBLEMS;

export class VideoProblem extends Error {
  constructor(public problem: Problem) {
    super(PROBLEMS[problem]);
  }
}

/** A video with its location removed: the only kind `uploadBite` takes. */
export interface ReadyVideo {
  file: File;
  duration: number;
  dim?: { w: number; h: number };
}

/** Check and clean a chosen file. Nothing is uploaded. Throws VideoProblem. */
export async function prepareVideo(
  file: File,
  lengthOf: (file: File) => Promise<number | undefined> = playerLength
): Promise<ReadyVideo> {
  const named = /\.(mp4|m4v|mov|qt)$/i.test(file.name);
  const typed = /^video\/(mp4|quicktime|x-m4v)$/i.test(file.type);
  if (!typed && !(named && !file.type)) throw new VideoProblem('type');
  if (file.size > MAX_BYTES) throw new VideoProblem('size');
  const source = await file.arrayBuffer().catch(() => {
    throw new VideoProblem('location');
  });
  const start = new Uint8Array(source, 0, Math.min(12, source.byteLength));
  // A WebM with an .mp4 name is the wrong type, not a damaged file.
  if (start[0] === 0x1a && start[1] === 0x45) throw new VideoProblem('type');
  if (!looksLikeMp4(start)) throw new VideoProblem('location');

  let clean;
  try {
    clean = cleanMp4(source);
  } catch (error) {
    console.warn('[Bites] Not cleaned:', error);
    throw new VideoProblem('location');
  }
  const type = String.fromCharCode(...start.subarray(8, 11)) === 'qt ' ? 'video/quicktime' : null;
  const mime = type ?? (/quicktime/i.test(file.type) ? 'video/quicktime' : 'video/mp4');
  // The original file name can say where or when: don't send it on.
  const name = mime === 'video/quicktime' ? 'bite.mov' : 'bite.mp4';
  const ready = new File([clean.bytes], name, { type: mime });
  const duration = clean.duration ?? (await lengthOf(ready));
  if (!duration || !Number.isFinite(duration)) throw new VideoProblem('unreadable');
  if (tooLong(duration)) throw new VideoProblem('length');
  return { file: ready, duration, dim: clean.dim };
}

function loadVideo(file: File): { video: HTMLVideoElement; loaded: Promise<void>; free(): void } {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  const loaded = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), 10_000);
    const settle = (done: () => void) => () => {
      clearTimeout(timer);
      done();
    };
    video.onloadeddata = settle(resolve);
    video.onerror = settle(() => reject(new Error('cannot be played here')));
  });
  video.src = url;
  return {
    video,
    loaded,
    free: () => {
      video.removeAttribute('src');
      URL.revokeObjectURL(url);
    }
  };
}

async function playerLength(file: File): Promise<number | undefined> {
  const { video, loaded, free } = loadVideo(file);
  try {
    await loaded;
    return video.duration;
  } catch {
    return undefined;
  } finally {
    free();
  }
}

async function takeStill(video: HTMLVideoElement, loaded: Promise<void>): Promise<File | null> {
  // iPhones load no picture until a video plays, and load() alone gives a black
  // one. It's muted. If the phone won't play it, there's no cover.
  await Promise.all([loaded, video.play()]);
  video.pause();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 3000);
    video.onseeked = () => {
      clearTimeout(timer);
      resolve();
    };
    video.currentTime = Math.min(0.5, video.duration / 2 || 0);
  });
  const scale = Math.min(1, POSTER_EDGE / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  if (!canvas.width || !canvas.height) return null;
  canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((go) => canvas.toBlob(go, 'image/jpeg', 0.8));
  return blob && new File([blob], 'bite.jpg', { type: 'image/jpeg' });
}

/** A still from just after the start, or null. Ends when stopped, or after STILL_MS. */
async function takePoster(file: File, signal: AbortSignal): Promise<File | null> {
  const { video, loaded, free } = loadVideo(file);
  let end: (why: string) => void = () => {};
  const ended = new Promise<never>((_, reject) => (end = (why) => reject(new Error(why))));
  const timer = setTimeout(() => end('timed out'), STILL_MS);
  const stop = () => end('stopped');
  signal.addEventListener('abort', stop);
  try {
    return await Promise.race([takeStill(video, loaded), ended]);
  } catch (error) {
    console.warn('[Bites] No cover:', error);
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    video.pause();
    free();
  }
}

// ── Sending ──────────────────────────────────────────────────────

export interface Sending {
  signal: AbortSignal;
  onProgress: (part: number) => void;
}

class ServerRefusal extends Error {
  constructor(
    public status: number,
    public body: string
  ) {
    super(`HTTP ${status}: ${body.slice(0, 200)}`);
  }
}

/** One request, as JSON. Stops only when nothing moves. */
export function sendFile(
  method: string,
  url: string,
  body: File | FormData,
  headers: Record<string, string>,
  { signal, onProgress }: Sending
): Promise<any> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('stopped'));
    const xhr = new XMLHttpRequest();
    let timer: ReturnType<typeof setTimeout>;
    const wait = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        reject(new Error('the upload stopped moving'));
        xhr.abort();
      }, ms);
    };
    const stop = () => xhr.abort();
    const settle = (done: () => void) => () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      done();
    };
    signal.addEventListener('abort', stop, { once: true });
    xhr.upload.onprogress = (e) => {
      wait(STALL_MS);
      if (e.lengthComputable && e.total) onProgress(e.loaded / e.total);
    };
    xhr.upload.onload = () => wait(ANSWER_MS);
    xhr.onerror = settle(() => reject(new Error('the connection failed')));
    xhr.onabort = settle(() => reject(new Error('stopped')));
    xhr.onload = settle(() => {
      if (xhr.status < 200 || xhr.status > 299)
        return reject(new ServerRefusal(xhr.status, xhr.responseText));
      try {
        resolve(JSON.parse(xhr.responseText));
      } catch {
        reject(new Error('the server sent no answer we can read'));
      }
    });
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    wait(STALL_MS);
    xhr.send(body);
  });
}

async function authorization(ndk: NDK, kind: number, tags: string[][], content = '') {
  const event = new NDKEvent(ndk);
  event.kind = kind;
  event.content = content;
  event.created_at = Math.floor(Date.now() / 1000);
  event.tags = [...tags, ['expiration', String(event.created_at + 60 * 60)]];
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    event.sign(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('signing timed out')), SIGN_MS);
    })
  ]).finally(() => clearTimeout(timer));
  return { Authorization: `Nostr ${btoa(JSON.stringify(event.rawEvent()))}` };
}

interface Stored {
  url: string;
  /** Hash and size of what the server serves, if it says. */
  hash?: string;
  size?: number;
  type?: string;
}

/** What the server serves, which can differ: nostr.build turns a MOV into an MP4. */
export function servedType({ url, type }: Stored, sent: string): string {
  if (/^video\/[\w.+-]+$/i.test(type ?? '')) return type!.toLowerCase();
  const ending = /\.(mp4|mov)$/i.exec(new URL(url).pathname)?.[1].toLowerCase();
  return ending ? (ending === 'mp4' ? 'video/mp4' : 'video/quicktime') : sent;
}

async function toBlossom(
  ndk: NDK,
  server: string,
  file: File,
  hash: string,
  sending: Sending
): Promise<Stored> {
  const auth = await authorization(
    ndk,
    24242,
    [
      ['t', 'upload'],
      ['x', hash]
    ],
    'Upload file'
  );
  const url = `${server}/upload`;
  const answer = await sendFile('PUT', url, file, { ...auth, 'Content-Type': file.type }, sending);
  return { url: answer?.url, hash: answer?.sha256, size: answer?.size, type: answer?.type };
}

async function toNostrBuild(ndk: NDK, file: File, sending: Sending): Promise<Stored> {
  const attempt = async () => {
    const body = new FormData();
    body.append('file[]', file);
    const auth = await authorization(ndk, 27235, [
      ['u', NOSTR_BUILD],
      ['method', 'POST']
    ]);
    return sendFile('POST', NOSTR_BUILD, body, auth, sending);
  };
  // A remote signer can take so long that the first one arrives out of date.
  const answer = await attempt().catch((error) => {
    const old =
      error instanceof ServerRefusal &&
      ([401, 403].includes(error.status) || /nip-?98|expired|created_at/i.test(error.body));
    if (!old) throw error;
    return attempt();
  });
  const stored = answer?.data?.[0];
  return { url: stored?.url, hash: stored?.sha256, size: stored?.size, type: stored?.mime };
}

/** Upload a prepared video. Its poster is separate, so the video can be kept first. */
export async function uploadBite(
  ndk: NDK,
  video: ReadyVideo,
  sending: Sending
): Promise<UploadedVideo> {
  const { file } = video;
  if (!ndk.signer) throw new Error('not signed in');
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const { pubkey } = await ndk.signer.user();

  let stored: Stored | null = null;
  for (const server of await fetchBlossomServers(ndk, pubkey)) {
    try {
      stored = await toBlossom(ndk, server, file, hash, sending);
      if (/^https:\/\//.test(stored.url ?? '')) break;
      stored = null;
    } catch (error) {
      if (sending.signal.aborted) throw error;
      console.warn(`[Bites] ${server} failed:`, error);
    }
  }
  stored ??= await toNostrBuild(ndk, file, sending);
  if (!/^https:\/\//.test(stored.url ?? '')) throw new Error('the server gave no address');

  return {
    url: stored.url,
    mime: servedType(stored, file.type),
    size: typeof stored.size === 'number' && stored.size > 0 ? stored.size : file.size,
    duration: video.duration,
    dim: video.dim,
    hash: stored.hash?.toLowerCase() === hash ? hash : undefined
  };
}

/** Take a still and upload it. One that fails is left out. */
export async function uploadPoster(ndk: NDK, video: File, signal: AbortSignal) {
  try {
    const poster = await takePoster(video, signal);
    if (!poster || signal.aborted) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const url = await Promise.race([
      uploadImage(ndk, poster),
      new Promise<undefined>((go) => (timer = setTimeout(() => go(undefined), POSTER_MS)))
    ]).finally(() => clearTimeout(timer));
    return url && /^https:\/\//.test(url) ? url : undefined;
  } catch (error) {
    console.warn('[Bites] No poster:', error);
    // Safari fails open requests just before the page goes. Wait for that, or the
    // Bite would be published as its creator leaves.
    await new Promise((go) => setTimeout(go, LEAVING_MS));
    return undefined;
  }
}
