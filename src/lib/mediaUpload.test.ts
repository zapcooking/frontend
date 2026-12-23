import { readFileSync } from 'node:fs';
import NDK, { NDKEvent, NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadImage, uploadImages, uploadToNostrBuild, uploadVideo } from './mediaUpload';

vi.mock('$app/environment', () => ({ browser: true }));

/** gps-track.mov has a made-up location in its metadata and a location track. */
const read = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./video/fixtures/${name}`, import.meta.url)));
const mov = read('gps-track.mov');
const mp4 = read('plain.mp4');
const LOCATION = /40\.6892|074\.0445|quicktime\.location/;

const BLOSSOM = 'https://blossom.example';
const NOSTR_BUILD = 'https://nostr.build/api/v2/upload/files';

const bytesOf = async (file: Blob) => Buffer.from(await file.arrayBuffer());
const video = (bytes: Uint8Array, name: string, type: string) =>
  new File([new Uint8Array(bytes)], name, { type });

/** A signed-in member, with these Blossom servers in their list. */
function member(servers: string[]): NDK {
  const ndk = new NDK({ signer: NDKPrivateKeySigner.generate() });
  const list = new NDKEvent(ndk, {
    kind: 10063,
    content: '',
    created_at: 1,
    pubkey: '',
    tags: servers.map((url) => ['server', url])
  });
  vi.spyOn(ndk, 'fetchEvent').mockResolvedValue(list);
  return ndk;
}

interface Sent {
  url: string;
  file: File;
  contentType?: string;
}
let sent: Sent[] = [];
let blossomWorks = true;

beforeEach(() => {
  sent = [];
  blossomWorks = true;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = init.body;
    const file = (body instanceof FormData ? body.get('file[]') : body) as File;
    sent.push({
      url,
      file,
      contentType: (init.headers as Record<string, string>)['Content-Type']
    });
    if (url === NOSTR_BUILD) return Response.json({ data: [{ url: 'https://nostr.build/v' }] });
    return blossomWorks
      ? Response.json({ url: `${BLOSSOM}/v` })
      : new Response('no', { status: 500 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function expectClean({ file }: Sent, name: string, type: string) {
  const text = (await bytesOf(file)).toString('latin1');
  expect(text).not.toMatch(LOCATION);
  expect(text).toContain('mdat');
  expect(file.size).toBe(mov.length);
  expect([file.name, file.type]).toEqual([name, type]);
}

describe('uploading a video that has a location', () => {
  const holiday = () => video(mov, 'Home, 12 Elm St.mov', 'video/quicktime');

  it('the original does have it', async () => {
    expect((await bytesOf(holiday())).toString('latin1')).toMatch(LOCATION);
  });

  it("sends it without the location to the member's own server", async () => {
    expect(await uploadVideo(member([BLOSSOM]), holiday())).toBe(`${BLOSSOM}/v`);
    expect(sent.map((s) => s.url)).toEqual([`${BLOSSOM}/upload`]);
    expect(sent[0].contentType).toBe('video/quicktime');
    await expectClean(sent[0], 'video.mov', 'video/quicktime');
  });

  it('sends it without the location to nostr.build', async () => {
    expect(await uploadVideo(member([]), holiday())).toBe('https://nostr.build/v');
    expect(sent.map((s) => s.url)).toEqual([NOSTR_BUILD]);
    await expectClean(sent[0], 'video.mov', 'video/quicktime');
  });

  it('and to nostr.build after their own server fails', async () => {
    blossomWorks = false;
    expect(await uploadVideo(member([BLOSSOM]), holiday())).toBe('https://nostr.build/v');
    expect(sent.map((s) => s.url)).toEqual([`${BLOSSOM}/upload`, NOSTR_BUILD]);
    for (const request of sent) await expectClean(request, 'video.mov', 'video/quicktime');
  });
});

it('sends an MP4 as one, whatever it was called', async () => {
  await uploadVideo(member([]), video(mp4, 'VID_20261219_Lisbon', ''));
  expect([sent[0].file.name, sent[0].file.type]).toEqual(['video.mp4', 'video/mp4']);
  expect(sent[0].file.size).toBe(mp4.length);
});

describe('a video that cannot be cleaned', () => {
  const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...Array(60).fill(0)]);
  const fragmented = new Uint8Array([...mp4, 0, 0, 0, 8, ...Buffer.from('moof')]);
  const cut = mov.slice(0, mov.length - 100);
  const wrongType = 'Videos can be MP4 or MOV. Try another one.';
  const notCleaned =
    "We couldn't remove location data from this video, so it wasn't uploaded. Try another video.";
  const cases: [string, File, string][] = [
    ['a WebM', video(webm, 'clip.webm', 'video/webm'), wrongType],
    ['a WebM named .mp4', video(webm, 'clip.mp4', 'video/mp4'), wrongType],
    ['an empty file', video(new Uint8Array(), 'clip.mp4', 'video/mp4'), wrongType],
    ['a fragmented MP4', video(fragmented, 'clip.mp4', 'video/mp4'), notCleaned],
    ['a damaged MOV', video(cut, 'clip.mov', 'video/quicktime'), notCleaned]
  ];
  for (const [name, file, message] of cases)
    for (const servers of [[BLOSSOM], []])
      it(`sends nothing for ${name}, with ${servers.length} Blossom servers`, async () => {
        await expect(uploadVideo(member(servers), file)).rejects.toThrow(message);
        expect(sent).toEqual([]);
      });

  it('sends nothing when the file can no longer be read', async () => {
    const file = video(mov, 'clip.mov', 'video/quicktime');
    file.arrayBuffer = () => Promise.reject(new Error('gone'));
    await expect(uploadVideo(member([BLOSSOM]), file)).rejects.toThrow("couldn't read this video");
    expect(sent).toEqual([]);
  });
});

describe('a video chosen with the photo button', () => {
  it('goes out without its location or its name, to both places', async () => {
    blossomWorks = false;
    await uploadImage(member([BLOSSOM]), video(mov, 'Home, 12 Elm St.mov', 'video/quicktime'));
    expect(sent.map((s) => s.url)).toEqual([`${BLOSSOM}/upload`, NOSTR_BUILD]);
    for (const request of sent) await expectClean(request, 'video.mov', 'video/quicktime');
  });

  it('is refused, and nothing is sent, when it cannot be cleaned', async () => {
    const cut = video(mov.slice(0, -100), 'clip.mov', 'video/quicktime');
    await expect(uploadImage(member([BLOSSOM]), cut)).rejects.toThrow(
      "couldn't remove location data"
    );
    expect(sent).toEqual([]);
  });
});

/** What the recipe, shop and article pickers send through. */
describe('a video sent straight to nostr.build', () => {
  const form = (...files: File[]) => {
    const body = new FormData();
    for (const file of files) body.append('file[]', file);
    return body;
  };

  it('goes out without its location or its name', async () => {
    const file = video(mov, 'Home, 12 Elm St.mov', 'video/quicktime');
    const result = await uploadToNostrBuild(member([BLOSSOM]), form(file));
    expect(result.data[0].url).toBe('https://nostr.build/v');
    expect(sent.map((s) => s.url)).toEqual([NOSTR_BUILD]);
    await expectClean(sent[0], 'video.mov', 'video/quicktime');
  });

  it('is refused, and nothing is sent or signed, when it cannot be cleaned', async () => {
    const ndk = member([]);
    const sign = vi.spyOn(ndk.signer!, 'sign');
    const webm = video(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]), 'clip.webm', 'video/webm');
    await expect(uploadToNostrBuild(ndk, form(webm))).rejects.toThrow('Videos can be MP4 or MOV');
    const cut = video(mov.slice(0, -100), 'clip.mov', 'video/quicktime');
    await expect(uploadToNostrBuild(ndk, form(cut))).rejects.toThrow(
      "couldn't remove location data"
    );
    expect(sent).toEqual([]);
    expect(sign).not.toHaveBeenCalled();
  });
});

describe('a photo that has a location', () => {
  const jpeg = new Uint8Array(readFileSync(new URL('./fixtures/photo/gps.jpg', import.meta.url)));
  const photo = (name = 'a.jpg') => new File([jpeg], name, { type: 'image/jpeg' });
  const heic = () => new File(['\0\0\0\x14ftypheic GPS 40.6892'], 'b.heic', { type: 'image/heic' });
  const message =
    "We couldn't remove location data from this photo, so it wasn't uploaded. Try another photo, or a screenshot of this one.";

  it('goes out without it, to both places', async () => {
    expect(Buffer.from(jpeg).toString('latin1')).toMatch(LOCATION);
    blossomWorks = false;
    await uploadImage(member([BLOSSOM]), photo());
    expect(sent.map((s) => s.url)).toEqual([`${BLOSSOM}/upload`, NOSTR_BUILD]);
    for (const { file } of sent) {
      expect((await bytesOf(file)).toString('latin1')).not.toMatch(LOCATION);
    }
  });

  it('is refused, and nothing is sent, when it cannot be cleaned', async () => {
    await expect(uploadImage(member([BLOSSOM]), heic())).rejects.toThrow(message);
    const body = new FormData();
    body.append('file[]', heic());
    await expect(uploadToNostrBuild(member([]), body)).rejects.toThrow(message);
    expect(sent).toEqual([]);
  });

  it('does not stop the others chosen with it', async () => {
    const urls: string[] = [];
    const files = [photo('1.jpg'), heic(), photo('2.jpg')];
    await expect(uploadImages(member([]), files, (url) => urls.push(url))).rejects.toThrow(message);
    expect(sent.map((s) => s.file.name)).toEqual(['1.jpg', '2.jpg']);
    expect(urls).toHaveLength(2);
  });
});

/** Both pickers take videos, so neither may upload any other way. */
describe('the pickers upload only through uploadToNostrBuild', () => {
  for (const path of ['MediaUploader.svelte', 'reads/TiptapEditor.svelte'])
    it(path, () => {
      const source = readFileSync(new URL(`../components/${path}`, import.meta.url), 'utf8');
      expect(source).toMatch(/await uploadToNostrBuild\(\$ndk, body\)/);
      expect(source).not.toMatch(/\bfetch(Json)?\(|XMLHttpRequest|nostr\.build\/api/);
    });
});
