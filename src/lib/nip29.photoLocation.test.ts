import { writable } from 'svelte/store';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { afterEach, expect, it, vi } from 'vitest';

const ndk = new NDK({ signer: NDKPrivateKeySigner.generate() });
vi.mock('$lib/nostr', () => ({
  ndk: writable(null),
  userPublickey: writable(''),
  getCurrentRelays: () => []
}));
import { ndk as store } from '$lib/nostr';
import { uploadGroupPicture } from './nip29';

afterEach(() => vi.unstubAllGlobals());

/** Group chat photos and group pictures both go through here. */
it('sends the redrawn photo, never the original with its location', async () => {
  (store as unknown as { set(value: NDK): void }).set(ndk);
  // Redrawing is the browser's work: this stands in for it.
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 2, close() {} }));
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => ({ drawImage() {} }),
      toBlob: (done: (b: Blob) => void, type: string) => done(new Blob(['redrawn'], { type }))
    })
  });
  const sent: File[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push((init.body as FormData).get('file[]') as File);
    return Response.json({ data: [{ url: 'https://nostr.build/p.jpg' }] });
  });

  const photo = new File(['Exif GPS 40.6892'], 'photo.jpg', { type: 'image/jpeg' });
  expect(await uploadGroupPicture(photo)).toBe('https://nostr.build/p.jpg');
  expect(sent).toHaveLength(1);
  expect(await sent[0].text()).toBe('redrawn');
});
