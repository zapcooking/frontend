// @vitest-environment jsdom

/** A one-tap zap that may still go through never opens the zap window, which could pay it twice. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NDK, { NDKUser } from '@nostr-dev-kit/ndk';
import { tick } from 'svelte';

// The first test to load a component waits for it to compile.
vi.setConfig({ testTimeout: 30000 });

const OTHER = 'b'.repeat(64);
const h = vi.hoisted(() => ({ zap: vi.fn(), toast: vi.fn(), windows: 0 }));

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ getUser: ({ pubkey }: { pubkey: string }) => ({ pubkey }) }),
    userPublickey: writable('a'.repeat(64)),
    userProfilePictureOverride: writable('')
  };
});
vi.mock('$lib/oneTapZap', () => ({
  canOneTapZap: () => true,
  sendOneTapZap: h.zap,
  getOneTapAmount: () => 21
}));
vi.mock('$lib/toast', () => ({ showToast: h.toast }));
vi.mock('$lib/profileResolver', () => ({
  resolveProfileByPubkey: async () => ({ name: 'Chef', lud16: 'chef@zap.cooking' })
}));
vi.mock('$lib/stores/groupZapReceipts', async () => {
  const { writable } = await import('svelte/store');
  return { requestZapReceipts: vi.fn(), zapReceiptStore: writable(new Map()) };
});

vi.mock('./ZapModal.svelte', async () => {
  const { default: Plain } = (await import('./icons/CheffyIcon.svelte')) as { default: any };
  return {
    default: class extends Plain {
      constructor(options: { props?: { open?: boolean } }) {
        super({ ...options, props: {} });
        h.windows++;
      }
    }
  };
});
vi.mock('./NoteContent.svelte', () => import('./icons/CheffyIcon.svelte'));
vi.mock('./CustomAvatar.svelte', () => import('./icons/CheffyIcon.svelte'));
vi.mock('./CustomName.svelte', () => import('./icons/CheffyIcon.svelte'));

const mounted: { $destroy(): void }[] = [];
async function mount(load: Promise<{ default: any }>, props: Record<string, unknown>) {
  const { default: Component } = await load;
  mounted.push(new Component({ target: document.body, props }));
  await tick();
}

beforeEach(() => {
  h.windows = 0;
  h.toast.mockClear();
});
afterEach(() => {
  mounted.splice(0).forEach((c) => c.$destroy());
  document.body.innerHTML = '';
});

const places: [string, () => Promise<void>, () => HTMLElement | null | undefined][] = [
  [
    'the zap button',
    () => mount(import('./ZapButton.svelte'), { user: Object.assign(new NDKUser({ pubkey: OTHER }), { ndk: new NDK() }) }),
    () => document.querySelector<HTMLElement>('[title="Zap 21 sats"]')
  ],
  [
    'a group message',
    () =>
      mount(import('$lib/components/groups/GroupMessage.svelte'), {
        id: 'e'.repeat(64), sender: OTHER, content: 'Hi', created_at: 1
      }),
    () => document.querySelector<HTMLElement>('[title="Zap 21 sats"]')
  ]
];

describe('a one-tap zap that did not succeed', () => {
  for (const [where, show, button] of places) {
    it(`may still go through: ${where} says so and offers no other way to pay`, async () => {
      h.zap.mockResolvedValue({ success: false, status: 'pending' });
      await show();
      button()!.click();
      await vi.waitFor(() => expect(h.toast).toHaveBeenCalledOnce());
      await tick();
      expect(String(h.toast.mock.calls[0])).toMatch(/^info,.*pending/);
      expect(h.windows).toBe(0);
    });

    it(`sent nothing: ${where} opens the zap window`, async () => {
      h.zap.mockResolvedValue({ success: false, status: 'failed', error: 'No route' });
      await show();
      button()!.click();
      await vi.waitFor(() => expect(h.windows).toBe(1));
    });
  }
});
