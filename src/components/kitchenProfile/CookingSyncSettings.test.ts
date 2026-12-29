// @vitest-environment jsdom

/**
 * The page and the "Forget everything" question, on two devices of one cook: the real
 * stores, service, encryption and signatures. Only the relays and the signer are stand-ins.
 * Numbers are the acceptance tests in the design.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event } from 'nostr-tools';

const alice = generateSecretKey();
const A = getPublicKey(alice);
const B = getPublicKey(generateSecretKey());
const key = nip44.v2.utils.getConversationKey(alice, A);

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ signer: {} }),
    userPublickey: writable(''),
    ndkReady: Promise.resolve()
  };
});
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
vi.mock('$lib/extensionRestore', () => ({
  whenExtensionRestored: async () => {},
  whenSignInRestored: async () => {}
}));
const signIn = vi.hoisted(() => ({ tell: new Set<(state: unknown) => void>() }));
vi.mock('$lib/authManager', () => ({
  whenAuthManagerCreated: async () => ({
    subscribe: (listener: (state: unknown) => void) => {
      signIn.tell.add(listener);
      return () => signIn.tell.delete(listener);
    }
  })
}));
vi.mock('$lib/services/ownRecords', () => ({ readOwnRecords: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  detectEncryptionMethod: () => 'nip44'
}));
vi.mock('$lib/keepers/find', () => ({
  fetchCurrentRecipes: vi.fn(),
  keeperFallbackTitle: (a: string) => a.split(':')[2],
  loadKeeperList: async () => []
}));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { cookingSyncFlag, cookingSyncOn } from '$lib/cookingSync/flag';
import { COOKING_SYNC_KIND } from '$lib/cookingSync/record';
import { decrypt, encrypt } from '$lib/encryptionService';
import { ndk, userPublickey } from '$lib/nostr';
import { readOwnRecords } from '$lib/services/ownRecords';
import { cookingSync, forgetEverywhere, startCookingSync } from '$lib/stores/cookingSync';
import { keepers, keepersFlag, refreshKeepers, saveKeeper } from '$lib/stores/keepers';
import {
  autoMemorySetting,
  cheffySharesDietaryGoal,
  cheffyUsesProfile,
  kitchenProfileFlag,
  kitchenSignals,
  recordDeliberateDinnerPick,
  refreshKitchenProfile,
  rememberFromCheffyMessage,
  canUndoAutoMemory,
  cheffyAutoMemoryFlag,
  savedKitchenProfile,
  saveKitchenProfileField,
  saveUsualSwap,
  setAutoMemory,
  setCheffySharesDietaryGoal,
  setCheffyUsesProfile,
  usualSwapsFlag
} from '$lib/stores/kitchenProfile';
import CookingSyncSettings from './CookingSyncSettings.svelte';
import WhatCheffyRemembers from './WhatCheffyRemembers.svelte';

const account = userPublickey as Writable<string>;
const SOUP = `30023:${'ab'.repeat(32)}:soup`;
const STEW = `30023:${'ab'.repeat(32)}:stew`;

let onRelays: Event[];
let sent: Event[];
let reachable: boolean;
let clock = 1_800_000_000;
const later = (seconds = 10) => vi.setSystemTime((clock += seconds) * 1000);
const newest = () =>
  onRelays
    .filter((e) => e.kind === COOKING_SYNC_KIND)
    .sort((x, y) => y.created_at - x.created_at || (x.id < y.id ? -1 : 1))[0];
const inRecord = () => JSON.parse(nip44.v2.decrypt(newest().content, key));

let stop = () => {};
let page: Array<{ $destroy(): void }> = [];
let holding: string;
const devices = new Map<string, Array<[string, string]>>();

function leave() {
  for (const part of page) part.$destroy();
  page = [];
  stop();
  stop = () => {};
  document.body.innerHTML = '';
}
/** Opens the page on one of the devices. Each has its own storage. */
async function openOn(name: string, { settle = true } = {}) {
  leave();
  account.set('');
  devices.set(holding, Object.entries({ ...localStorage }));
  localStorage.clear();
  for (const [k, v] of devices.get(name) ?? []) localStorage.setItem(k, v);
  holding = name;
  account.set(A);
  refreshKitchenProfile();
  refreshKeepers();
  stop = startCookingSync(window);
  page = [
    new WhatCheffyRemembers({ target: document.body }),
    new CookingSyncSettings({ target: document.body })
  ];
  if (settle) await idle();
}
const idle = async () => {
  await vi.waitFor(() => expect(get(cookingSync).busy).toBe(false));
  await new Promise((r) => setTimeout(r, 0));
};
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const part = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);
async function tap(name: string) {
  const found = button(name);
  if (!found) throw new Error(`No "${name}" in: ${text()}`);
  found.click();
  await new Promise((r) => setTimeout(r, 0));
}
async function turnOn() {
  await tap('Set up sync');
  await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
  await tap('Turn on sync');
  await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
  await idle();
}
const has = () => ({
  servings: get(savedKitchenProfile).householdServings,
  favorites: get(keepers).map((k) => k.a)
});
const save = (a: string) => saveKeeper(A, { a, hash: '1'.repeat(64) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  later();
  [onRelays, sent, reachable, holding] = [[], [], true, 'none'];
  devices.clear();
  localStorage.clear();
  for (const flag of [kitchenProfileFlag, cookingSyncFlag, keepersFlag, usualSwapsFlag]) {
    flag.set(true);
  }
  cheffyAutoMemoryFlag.set(true);
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ now: clock }) }));
  vi.mocked(readOwnRecords).mockImplementation(async () => {
    const event = reachable ? newest() : undefined;
    return {
      events: event ? [new NDKEvent(undefined, structuredClone(event))] : [],
      complete: reachable,
      enough: reachable,
      silent: [],
      deletedAt: new Map()
    };
  });
  vi.mocked(encrypt).mockImplementation(async (_pk: string, plain: string) => ({
    ciphertext: nip44.v2.encrypt(plain, key),
    method: 'nip44'
  }));
  vi.mocked(decrypt).mockImplementation(async (_pk: string, locked: string) =>
    nip44.v2.decrypt(locked, key)
  );
  vi.spyOn(NDKEvent.prototype, 'sign').mockImplementation(async function (this: NDKEvent) {
    const { kind, content, tags, created_at } = this;
    const { pubkey, id, sig, ...rest } = finalizeEvent(
      { kind: kind!, content, tags, created_at: created_at ?? clock },
      alice
    );
    Object.assign(this, { pubkey, id, sig, created_at: rest.created_at });
    return sig;
  });
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (this: NDKEvent) {
    const event = this.rawEvent() as Event;
    sent.push(event);
    if (!reachable) throw new Error('Not enough relays received the event');
    onRelays.push(event);
    return new Set() as never;
  });
});
afterEach(() => {
  leave();
  account.set('');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('turning it on', () => {
  it('test 22: opening the page and looking sends nothing', async () => {
    await openOn('one');
    save(SOUP);
    expect(readOwnRecords).not.toHaveBeenCalled();
    expect(text()).toContain('Relays can see that this account has cooking preferences');
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-adds-there')!.textContent).toContain('soup'));
    await tap('Cancel');
    expect([part('sync-preview'), get(cookingSync).mode, sent]).toEqual([null, 'never', []]);
  });

  it('test 1: the second device sees both directions, picks a value and leaves one out', async () => {
    await openOn('one');
    saveKitchenProfileField('householdServings', 4);
    save(SOUP);
    await turnOn();
    expect(text()).toContain('On. Synced with your other devices.');
    expect(get(cookingSyncOn)).toBe(true);
    later();
    await openOn('two');
    saveKitchenProfileField('householdServings', 2);
    save(STEW);
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(part('sync-adds-here')!.textContent).toContain('soup');
    expect(part('sync-adds-there')!.textContent).toContain('stew');
    expect(part('sync-differ-householdServings')!.textContent).toMatch(/4 servings.*2 servings/s);
    part('sync-adds-there')!.querySelector('input')!.click();
    part('sync-differ-householdServings')!
      .querySelector<HTMLInputElement>('input[value=device]')!
      .click();
    await tap('Turn on sync');
    await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
    await idle();
    expect(has()).toEqual({ servings: 2, favorites: [SOUP] });
    later();
    await openOn('one');
    expect(has()).toEqual({ servings: 2, favorites: [SOUP] });
  });

  it('asks again when something changed while the cook was looking', async () => {
    await openOn('one');
    save(SOUP);
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    save(STEW);
    await tap('Turn on sync');
    await vi.waitFor(() => expect(text()).toContain('Something changed since'));
    expect([sent, get(cookingSync).mode]).toEqual([[], 'never']);
    expect(part('sync-adds-there')!.textContent).toContain('stew');
    await tap('Turn on sync');
    await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
    await idle();
    expect(text()).toContain('On. Synced with your other devices.');
    expect(text()).not.toContain('Something changed since');
  });
});

describe('after a change', () => {
  it('saves it a moment later, and what a sync wrote here is not a change', async () => {
    await openOn('one');
    await turnOn();
    const [before, timeouts] = [sent.length, vi.spyOn(globalThis, 'setTimeout')];
    const due = () => timeouts.mock.calls.filter((call: unknown[]) => call[1] === 4000);
    later();
    save(SOUP);
    expect([sent.length, due().length]).toEqual([before, 1]);
    due()[0][0]();
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    await idle();
    expect(Object.keys(inRecord().favorites)).toEqual([SOUP]);
    // Taken in on the other device: nothing to save there.
    later();
    await openOn('two');
    await turnOn();
    later();
    await openOn('one');
    saveKitchenProfileField('householdServings', 6);
    due().at(-1)![0]();
    await vi.waitFor(() => expect(inRecord().fields.householdServings.value).toBe(6));
    later();
    timeouts.mockClear();
    const count = sent.length;
    await openOn('two');
    expect(has()).toEqual({ servings: 6, favorites: [SOUP] });
    expect([due().length, sent.length]).toEqual([0, count]);
  });

  it('test 10: says so when relays cannot be reached, keeps the change, and tries again', async () => {
    await openOn('one');
    await turnOn();
    reachable = false;
    save(SOUP);
    await openOn('one');
    expect(text()).toContain('Couldn’t reach enough relays');
    expect(has().favorites).toEqual([SOUP]);
    reachable = true;
    later();
    await tap('Try again');
    await idle();
    expect(text()).toContain('On. Synced with your other devices.');
    expect(Object.keys(inRecord().favorites)).toEqual([SOUP]);
  });

  it('an older Undo does not undo what another device saved since', async () => {
    await openOn('one');
    await turnOn();
    await openOn('two');
    await turnOn();
    later();
    saveKitchenProfileField('householdServings', 6, 'cheffy');
    await openOn('two');
    await openOn('one', { settle: false });
    const change = rememberFromCheffyMessage('I usually cook for four', A);
    expect(change).not.toBeNull();
    expect(canUndoAutoMemory(change)).toBe(true);
    // The same value again, but saved on the other device.
    later(100);
    await idle();
    await openOn('two');
    saveKitchenProfileField('householdServings', 5);
    await openOn('two');
    later();
    await openOn('one');
    expect(has().servings).toBe(5);
    expect(canUndoAutoMemory(change)).toBe(false);
  });
});

it('a login that was locked syncs by itself once it is unlocked', async () => {
  const setNdk = (ndk as unknown as Writable<unknown>).set;
  await openOn('one');
  save(SOUP);
  await turnOn();
  setNdk({});
  await openOn('one');
  expect(get(cookingSync).result?.problem).toBe('account');
  await vi.waitFor(() => expect(signIn.tell.size).toBe(1));
  setNdk({ signer: {} });
  for (const tell of signIn.tell) tell({ isAuthenticated: true, publicKey: A });
  await idle();
  expect(get(cookingSync).result).toMatchObject({ synced: true });
  // Only for that: other news about the login doesn't sync again.
  const reads = vi.mocked(readOwnRecords).mock.calls.length;
  for (const tell of signIn.tell) tell({ isAuthenticated: true, publicKey: A });
  await idle();
  expect(vi.mocked(readOwnRecords).mock.calls.length).toBe(reads);
  leave();
  expect(signIn.tell.size).toBe(0);
});

describe('turning it off', () => {
  beforeEach(async () => {
    await openOn('one');
    save(SOUP);
    await turnOn();
    later();
    await openOn('two');
    await turnOn();
    later();
  });

  it('on this device: nothing is sent, and everything stays', async () => {
    const before = sent.length;
    await tap('Turn off sync');
    await tap('On this device');
    await idle();
    expect([get(cookingSync).mode, get(cookingSyncOn), sent.length]).toEqual([
      'off',
      false,
      before
    ]);
    expect([has().favorites, Object.keys(inRecord().favorites)]).toEqual([[SOUP], [SOUP]]);
  });

  it('on all devices: the copy is emptied, and each keeps what it has', async () => {
    await tap('Turn off sync');
    await tap('On all my devices');
    await vi.waitFor(() => expect(part('sync-emptied')).not.toBeNull());
    expect(inRecord()).toMatchObject({ favorites: {}, fields: {} });
    later();
    await openOn('one');
    expect(get(cookingSync).mode).toBe('stopped');
    expect(part('sync-stopped')).not.toBeNull();
    expect(has().favorites).toEqual([SOUP]);
  });

  it('does not say relays were asked to delete it before they were', async () => {
    reachable = false;
    await tap('Turn off sync');
    await tap('On all my devices');
    await idle();
    expect(part('sync-emptied')).toBeNull();
    expect(part('sync-ids-waiting')).not.toBeNull();
  });
});

describe('Forget everything', () => {
  /** What the button clears here that doesn't sync (design, section 9A). */
  const fill = () => {
    saveKitchenProfileField('dietaryGoal', { id: 'keto', maxCarbsPerServing: 12 });
    setCheffyUsesProfile(true);
    setCheffySharesDietaryGoal(true);
    expect(saveUsualSwap({ from: 'butter', to: 'olive oil' })).toBeNull();
    setAutoMemory(false);
    recordDeliberateDinnerPick({ weekId: '2027-W02', day: 'monday', slot: 'dinner', minutes: 30 });
  };
  beforeEach(async () => {
    await openOn('one');
    saveKitchenProfileField('householdServings', 4);
    await turnOn();
    later();
    await openOn('two');
    fill();
    await turnOn();
    expect(get(cheffySharesDietaryGoal)).toBe(true);
    expect(get(savedKitchenProfile).swaps).toHaveLength(1);
    later();
  });

  it('test 23: the other device loses its goal, sharing, swaps and picks too', async () => {
    await openOn('one');
    await tap('Forget everything');
    await tap('Yes, forget everything');
    await idle();
    expect(text()).toContain('We’ve asked relays to delete the old copy.');
    later();
    await openOn('two');
    expect(get(savedKitchenProfile)).toEqual({});
    expect(get(cheffySharesDietaryGoal)).toBe(false);
    expect(get(kitchenSignals).picks).toEqual([]);
    // These stay, as with the button.
    expect([get(autoMemorySetting), get(cheffyUsesProfile)]).toEqual([false, true]);
    expect(get(cookingSync).mode).toBe('on');
  });

  it('test 24: a device where the cook turned sync off keeps everything', async () => {
    await tap('Turn off sync');
    await tap('On this device');
    await openOn('one');
    await tap('Forget everything');
    await tap('Yes, forget everything');
    await idle();
    later();
    await openOn('two');
    expect(get(savedKitchenProfile)).toMatchObject({
      householdServings: 4,
      dietaryGoal: { id: 'keto' },
      swaps: [{ from: 'butter' }]
    });
    expect(get(cheffySharesDietaryGoal)).toBe(true);
  });

  it('test 25: always asks, without Keepers too, and Cancel changes nothing', async () => {
    await openOn('one');
    const before = sent.length;
    expect(get(keepers)).toEqual([]);
    await tap('Forget everything');
    expect(part('forget-confirm-synced')!.textContent).toContain(
      'every other device that has synced'
    );
    expect(button('On this device')).toBeUndefined();
    await tap('Cancel');
    await idle();
    expect([has().servings, sent.length]).toEqual([4, before]);
  });

  it('test 26: with sync off, "On this device" sends nothing', async () => {
    await tap('Turn off sync');
    await tap('On this device');
    const [before, copy] = [sent.length, newest().id];
    await tap('Forget everything');
    await tap('On this device');
    await idle();
    later();
    await openOn('two');
    expect(get(savedKitchenProfile)).toEqual({});
    expect([sent.length, newest().id]).toEqual([before, copy]);
    // For a computer that's given away: nothing of it is left to read here.
    expect(localStorage.getItem(`zc.cookingSync.v1:${A}`)).not.toMatch(/household/);
    await openOn('one');
    expect([has().servings, inRecord().fields.householdServings.value]).toEqual([4, 4]);
  });

  it('test 27: with sync off, "On all my devices" clears the others', async () => {
    await tap('Turn off sync');
    await tap('On this device');
    await tap('Forget everything');
    await tap('On all my devices');
    await idle();
    expect(get(savedKitchenProfile)).toEqual({});
    later();
    await openOn('one');
    expect(get(savedKitchenProfile)).toEqual({});
  });

  it('"on this device" is refused when sync is on again by then', () => {
    expect(forgetEverywhere('device')).toBe(false);
    expect(has().servings).toBe(4);
  });

  it('clears a device that was stopped from another one, and the question says so', async () => {
    await tap('Turn off sync');
    await tap('On all my devices');
    await idle();
    later();
    await openOn('one');
    expect([get(cookingSync).mode, has().servings]).toEqual(['stopped', 4]);
    later();
    await openOn('two');
    await turnOn();
    await tap('Forget everything');
    expect(part('forget-confirm-synced')!.textContent!.replace(/\s+/g, ' ')).toMatch(
      /every other device that has synced.*Only a device where you turned sync off with “On this device”/
    );
    await tap('Yes, forget everything');
    await idle();
    expect(text()).toContain('unless you turned sync off there with “On this device”');
    later();
    await openOn('one');
    expect(get(savedKitchenProfile)).toEqual({});
  });

  it('what it says afterwards is gone when another account signs in', async () => {
    await tap('Forget everything');
    await tap('Yes, forget everything');
    await idle();
    expect(text()).toContain('Cheffy forgot everything on this device');
    account.set(B);
    await new Promise((r) => setTimeout(r, 0));
    expect(text()).not.toContain('Cheffy forgot everything on this device');
  });

  it('with the switch off, it works as it did before sync', async () => {
    cookingSyncFlag.set(false);
    await new Promise((r) => setTimeout(r, 0));
    const before = sent.length;
    await tap('Forget everything');
    expect(part('forget-confirm-synced')).toBeNull();
    expect(get(savedKitchenProfile)).toEqual({});
    expect(sent.length).toBe(before);
  });
});

it('test 21: a question for one account is closed when another signs in', async () => {
  await openOn('one');
  save(SOUP);
  await tap('Set up sync');
  await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
  account.set(B);
  await new Promise((r) => setTimeout(r, 0));
  expect(part('sync-preview')).toBeNull();
  expect([get(cookingSync).pubkey, get(cookingSync).mode, sent]).toEqual([B, 'never', []]);
});

describe('the synced copy makes no sense, on a device where sync is on', () => {
  for (const auto of [true, false]) {
    it(`says what is lost, and leaves automatic memory ${auto ? 'on' : 'off'}`, async () => {
      await openOn('one');
      setAutoMemory(auto);
      save(SOUP);
      await turnOn();
      later();
      const { kind, tags } = newest();
      const content = nip44.v2.encrypt('junk', key);
      onRelays.push(finalizeEvent({ kind, tags, content, created_at: clock }, alice));
      await openOn('one');
      await tap('Replace it');
      expect(text()).toContain('only in the old copy will be lost');
      await tap('Yes, replace it');
      await idle();
      expect(Object.keys(inRecord().favorites)).toEqual([SOUP]);
      expect(inRecord().autoMemory.value).toBe(auto ? 'on' : 'off');
      expect([get(cookingSync).mode, get(autoMemorySetting)]).toEqual(['on', auto]);
      expect(text()).not.toContain('Automatic memory is off');
    });
  }
});

describe('the synced copy makes no sense, on a device where sync is off', () => {
  const other = (content: string) => {
    const { kind, tags } = newest();
    onRelays.push(finalizeEvent({ kind, tags, content, created_at: clock }, alice));
  };
  const nothingChanged = () =>
    expect([sent.length, get(cookingSync).mode, get(autoMemorySetting), has().favorites]).toEqual([
      1,
      'never',
      true,
      [STEW]
    ]);
  let good: string;
  beforeEach(async () => {
    await openOn('one');
    save(SOUP);
    await turnOn();
    good = newest().content;
    later();
    other(nip44.v2.encrypt('junk', key));
    await openOn('two');
    save(STEW);
  });
  const look = async () => {
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-replace')).not.toBeNull());
  };

  it('test 28: says what is lost, replaces it, and turns automatic memory off', async () => {
    await look();
    expect(part('sync-replace')!.textContent).toMatch(
      /another device already syncs.*only in the old copy will be lost.*automatic memory/s
    );
    expect(part('sync-replace-items')!.textContent).toContain('stew');
    await tap('Replace it');
    await vi.waitFor(() => expect(part('sync-replace')).toBeNull());
    await idle();
    expect(Object.keys(inRecord().favorites)).toEqual([STEW]);
    expect([get(cookingSync).mode, get(autoMemorySetting)]).toEqual(['on', false]);
    expect(text()).toContain('Automatic memory is off');
    later();
    await openOn('one');
    expect(get(cookingSync).mode).toBe('stopped');
    expect(has().favorites).toEqual([SOUP]);
  });

  it('test 29: Cancel sends and changes nothing', async () => {
    await look();
    await tap('Cancel');
    await idle();
    expect(part('sync-replace')).toBeNull();
    nothingChanged();
  });

  it('test 30: offers "Try again" when it was not unlocked', async () => {
    vi.mocked(decrypt).mockRejectedValueOnce(new Error('invalid MAC'));
    await tap('Set up sync');
    await vi.waitFor(() => expect(button('Try again')).toBeDefined());
    expect(button('Replace it')).toBeUndefined();
    nothingChanged();
    await tap('Try again');
    await vi.waitFor(() => expect(part('sync-replace')).not.toBeNull());
  });

  it('test 31: a readable version that arrived since is shown instead', async () => {
    await look();
    later();
    other(good);
    await tap('Replace it');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(text()).toContain('Something changed since');
    expect(part('sync-adds-here')!.textContent).toContain('soup');
    nothingChanged();
  });
});
