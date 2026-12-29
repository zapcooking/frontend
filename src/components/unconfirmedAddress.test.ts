// @vitest-environment jsdom

/**
 * Anyone can type any address into their profile. Until something checks it,
 * it's shown as plain text, with nothing that looks like a verified mark.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  profile: { display_name: 'Not Alice', nip05: 'alice@example.com' }
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ getUser: () => ({}) }),
    userPublickey: writable(''),
    userProfilePictureOverride: writable(null),
    ensureNdkConnected: async () => {}
  };
});
vi.mock('$lib/followUpdate', () => ({ updateFollows: vi.fn(), followErrorMessage: () => '' }));
vi.mock('$lib/muteToggle', () => ({ setPubkeyMuted: vi.fn() }));
vi.mock('$lib/muteListStore', async () => {
  const { writable } = await import('svelte/store');
  return { mutedPubkeys: writable(new Set()), muteListStore: { load: vi.fn() } };
});
vi.mock('$lib/oneTapZap', () => ({ canOneTapZap: () => false, sendOneTapZap: vi.fn() }));
vi.mock('$lib/profileResolver', () => ({ resolveProfileByPubkey: async () => h.profile }));
vi.mock('$lib/profileCache', () => ({
  profileCacheManager: { getProfile: async () => ({ profile: h.profile }) }
}));
vi.mock('$lib/exploreUtils', () => ({ fetchPopularCooks: async () => [] }));
// Node gets Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
// They read from relays, and none of them is the address.
vi.mock('./Avatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CustomAvatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CustomName.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./MemberBadge.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./MediaLightbox.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./ZapModal.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./clink/NofferButton.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./streams/LiveAvatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./streams/LiveBadge.svelte', () => import('../test/Nothing.svelte'));

import ProfileSheet from './ProfileSheet.svelte';
import SuggestedFollowsModal from './SuggestedFollowsModal.svelte';

let shown: { $destroy(): void };

beforeEach(() => {
  // jsdom has no Web Animations, which the dialog's transitions use.
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
});
afterEach(() => {
  shown.$destroy();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** The elements whose own text is the address. */
const addresses = () =>
  [...document.querySelectorAll('*')].filter((el) =>
    [...el.childNodes].some(
      (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim() === h.profile.nip05
    )
  );

it('profile sheet: shows the address with no mark beside it', async () => {
  shown = new ProfileSheet({
    target: document.body,
    props: { open: true, pubkey: 'a'.repeat(64) }
  });
  await vi.waitFor(() => expect(addresses()).toHaveLength(1));
  const [address] = addresses();
  expect(address.querySelector('svg')).toBeNull();
  expect(address.previousElementSibling?.tagName.toLowerCase()).not.toBe('svg');
});

it('suggested follows: shows the address with no mark in the row', async () => {
  shown = new SuggestedFollowsModal({ target: document.body, props: { open: true } });
  await vi.waitFor(() => expect(addresses().length).toBeGreaterThan(0));
  for (const address of addresses()) {
    // The name and the address share this block; the tick box is outside it.
    const block = address.parentElement!;
    expect(block.textContent).toContain(h.profile.display_name);
    expect(block.querySelector('svg')).toBeNull();
  }
});
