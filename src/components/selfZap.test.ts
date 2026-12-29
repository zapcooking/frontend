// @vitest-environment jsdom

/** Your own posts, polls and streams show their zaps, with no way to add one. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import { tick } from 'svelte';
import type { Writable } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { getEngagementStore } from '$lib/engagementCache';

// The first test to load a component waits for it to compile.
vi.setConfig({ testTimeout: 30000 });

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const h = vi.hoisted(() => {
  // Nothing here may reach a relay.
  globalThis.WebSocket = class extends EventTarget {
    close() {}
    send() {}
  } as never;
  return { createZap: vi.fn(), prefetchZap: vi.fn() };
});

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/zapManager', () => ({
  ZapManager: class {
    createZap = h.createZap;
    prefetchZap = h.prefetchZap;
  }
}));
vi.mock('$lib/profileStore', async () => {
  const { readable } = await import('svelte/store');
  return {
    profileFor: () => readable({ status: 'found', profile: { lud16: 'chef@zap.cooking' } })
  };
});
const engagement = (sats: number) => ({
  loading: false,
  zaps: { totalAmount: sats * 1000, count: sats ? 1 : 0, topZappers: [], userZapped: false },
  reactions: { count: 0, userReactions: new Set(), groups: [] },
  comments: { count: 0 }
});
vi.mock('$lib/engagementCache', async () => {
  const { writable } = await import('svelte/store');
  const store = writable({});
  return { getEngagementStore: () => store, fetchEngagement: vi.fn() };
});
vi.mock('$lib/oneTapZap', () => ({
  canOneTapZap: () => false,
  sendOneTapZap: vi.fn(),
  getOneTapAmount: () => 21
}));
vi.mock('$lib/zapPollCache', async () => {
  const { writable } = await import('svelte/store');
  return {
    getZapPollResults: () => ({
      results: writable({
        satsByOption: new Map(),
        totalSats: 0,
        totalVoters: 0,
        voters: new Set(),
        votesByPubkey: new Map()
      }),
      cleanup: vi.fn(),
      addLocalZap: vi.fn()
    })
  };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return { activeWallet: writable({ id: 's', kind: 4, name: 'W' }), getWalletKindName: () => 'W' };
});
vi.mock('$lib/wallet/walletManager', () => ({
  sendPayment: vi.fn(),
  walletAvailability: () => 'ready',
  ensurePaymentWalletReady: async () => true
}));
vi.mock('$lib/wallet/webln', async () => {
  const { writable } = await import('svelte/store');
  return { weblnConnected: writable(false), weblnWalletName: writable('') };
});
vi.mock('$lib/wallet/payer', async () => {
  const { writable } = await import('svelte/store');
  return { payer: writable('spark'), paysInApp: writable(true) };
});
vi.mock('$lib/lightningService', () => ({ lightningService: { launchPayment: vi.fn() } }));
vi.mock('$lib/auth/requireAuth', async () => {
  const { writable } = await import('svelte/store');
  return { requireAuth: vi.fn(), signedIn: writable(true) };
});
vi.mock('$lib/wallet/zapWalletPrompt', async () => {
  const { writable } = await import('svelte/store');
  return {
    hasAnyWallet: writable(true),
    walletCheckPending: writable(false),
    shouldOfferWalletAtZap: () => false,
    zapWalletPromptSeen: () => true,
    offerWalletSetup: vi.fn()
  };
});
vi.mock('./NoteContent.svelte', async () => ({
  default: (await import('./icons/CheffyIcon.svelte')).default
}));

const setZaps = (sats: number) =>
  (getEngagementStore('') as unknown as Writable<unknown>).set(engagement(sats));
const mounted: { $destroy(): void }[] = [];
async function mount(load: Promise<{ default: any }>, props: Record<string, unknown>, me = ME) {
  (userPublickey as Writable<string>).set(me);
  const { default: Component } = await load;
  mounted.push(new Component({ target: document.body, props }));
  await tick();
}
const note = (pubkey: string, kind = 1, tags: string[][] = []) =>
  new NDKEvent(new NDK(), { id: 'e'.repeat(64), pubkey, kind, content: 'Q', tags, created_at: 1 });
const button = (title: string) =>
  document.body.querySelector<HTMLButtonElement>(`button[title="${title}"]`);

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  vi.clearAllMocks();
  setZaps(21);
});
afterEach(() => {
  mounted.splice(0).forEach((c) => c.$destroy());
  document.body.innerHTML = '';
});

describe('zapping yourself', () => {
  it('is not offered on your own note, whose total still opens', async () => {
    const onZapClick = vi.fn();
    const load = () => import('./NoteTotalZaps.svelte');
    await mount(load(), { event: note(ME), onZapClick });
    const bolt = button("You can't zap your own post")!;
    expect(bolt.disabled).toBe(true);
    bolt.click();
    expect(onZapClick).not.toHaveBeenCalled();
    expect(button('View 1 zap')!.disabled).toBe(false);
  });

  it('ignores a right-click or a touch on your own bolt', async () => {
    for (const [author, opens] of [
      [ME, 0],
      [OTHER, 1]
    ] as const) {
      for (const types of [['contextmenu'], ['touchstart', 'touchend']]) {
        const onZapClick = vi.fn();
        await mount(import('./NoteTotalZaps.svelte'), { event: note(author), onZapClick });
        const bolt = button(author === ME ? "You can't zap your own post" : 'Send a zap')!;
        for (const type of types) {
          const e = new Event(type, { bubbles: true, cancelable: true });
          if (type !== 'contextmenu') {
            const touches = type === 'touchstart' ? [{ clientX: 5, clientY: 5 }] : [];
            Object.assign(e, { touches });
          }
          bolt.dispatchEvent(e);
        }
        await tick();
        expect(onZapClick, `${types[0]} on ${author[0]}`).toHaveBeenCalledTimes(opens);
        mounted.splice(0).forEach((c) => c.$destroy());
      }
    }
  });

  it("is still offered on someone else's note, and signed out", async () => {
    for (const [author, me] of [
      [OTHER, ME],
      [ME, '']
    ]) {
      const onZapClick = vi.fn();
      await mount(import('./NoteTotalZaps.svelte'), { event: note(author), onZapClick }, me);
      button('Send a zap')!.click();
      expect(onZapClick).toHaveBeenCalledTimes(1);
      mounted.splice(0).forEach((c) => c.$destroy());
    }
  });

  it('dims the bolt on your own post only while no one has zapped it', async () => {
    for (const [file, title] of [
      [() => import('./NoteTotalZaps.svelte'), "You can't zap your own post"],
      [() => import('./ThreadCommentActions.svelte'), "You can't zap your own comment"]
    ] as const) {
      setZaps(0);
      await mount(file(), { event: note(ME) });
      const dim = () => button(title)!.classList.contains('opacity-50');
      expect(dim()).toBe(true);
      setZaps(21);
      await tick();
      expect(dim()).toBe(false);
      mounted.splice(0).forEach((c) => c.$destroy());
    }
    setZaps(0);
    await mount(import('./NoteTotalZaps.svelte'), { event: note(OTHER) });
    expect(button('Send a zap')!.classList.contains('opacity-50')).toBe(false);
  });

  it('is refused by the zap sheet, however it was opened', async () => {
    await mount(import('./ZapModal.svelte'), { open: true, event: note(ME) });
    await tick();
    expect(document.body.textContent).toContain("You can't zap yourself");
    expect(document.body.textContent).not.toContain('Send 21 sats');
    expect(document.body.textContent).not.toContain('Try Again');
    expect(h.prefetchZap).not.toHaveBeenCalled();
  });

  it("does not stop the zap sheet for someone else's note", async () => {
    await mount(import('./ZapModal.svelte'), { open: true, event: note(OTHER) });
    expect(document.body.textContent).toContain('Send 21 sats');
  });

  it('shows the results of your own zap poll in place of its votes', async () => {
    const poll = (by: string) =>
      note(by, 6969, [
        ['poll_option', '0', 'Soup'],
        ['poll_option', '1', 'Stew']
      ]);
    await mount(import('./ZapPollDisplay.svelte'), { event: poll(ME) });
    expect(document.querySelectorAll('.zp-row-result')).toHaveLength(2);
    mounted.splice(0).forEach((c) => c.$destroy());
    await mount(import('./ZapPollDisplay.svelte'), { event: poll(OTHER) });
    expect(document.querySelectorAll('.zp-row')).toHaveLength(2);
    expect(document.querySelectorAll('.zp-row-result')).toHaveLength(0);
  });

  it("shows a stream's host the total, and no Zap button", async () => {
    const props = { address: null, hostPubkey: ME, sats: 21, count: 1 };
    await mount(import('./streams/StreamZapTotal.svelte'), props);
    expect(button('Zap this stream')).toBeNull();
    expect(button('⚡ 21 sats across 1 zap')!.disabled).toBe(true);
    mounted.splice(0).forEach((c) => c.$destroy());
    await mount(import('./streams/StreamZapTotal.svelte'), props, OTHER);
    expect(button('Zap this stream')).not.toBeNull();
  });

  it('is not offered on your own comment', async () => {
    await mount(import('./ThreadCommentActions.svelte'), { event: note(ME) });
    expect(button("You can't zap your own comment")!.disabled).toBe(true);
    mounted.splice(0).forEach((c) => c.$destroy());
    await mount(import('./ThreadCommentActions.svelte'), { event: note(OTHER) });
    expect(button('Send zap')!.disabled).toBe(false);
  });
});
