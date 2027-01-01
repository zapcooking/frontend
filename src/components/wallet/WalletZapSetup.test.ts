// @vitest-environment jsdom
/** Turning on zaps: one button registers the address and puts it on the profile. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  profile: vi.fn(),
  free: vi.fn(),
  existing: vi.fn(),
  register: vi.fn(),
  sync: vi.fn()
}));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return { activeWallet: writable({ id: 1 }) };
});
vi.mock('$lib/spark', () => ({
  checkLightningAddressAvailable: m.free,
  getLightningAddress: m.existing,
  registerLightningAddress: m.register
}));
vi.mock('$lib/spark/profileSync', () => ({ syncLightningAddressToProfile: m.sync }));
vi.mock('$lib/wallet/zapAddress', async (original: () => Promise<object>) => ({
  ...(await original()),
  readZapProfile: m.profile
}));
vi.mock('$lib/ownKind0', () => ({}));

import type { Writable } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { activeWallet } from '$lib/wallet';
import WalletZapSetup from './WalletZapSetup.svelte';

const ME = 'a'.repeat(64);
const useWallet = (id: number) => (activeWallet as unknown as Writable<object>).set({ id });
let shown: WalletZapSetup;
const published = vi.fn();
type Stop = { loaded: (profile: object) => void; signed: () => void };
/** What their profile has as it is published, when that isn't what was read before. */
let now: object | null;
let whileSigning: () => void;
/** The new profile went out. */
const sent = vi.fn();
const done = vi.fn();
const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)!;
async function press(name: string) {
  expect(button(name), `${name} in: ${text()}`).toBeTruthy();
  button(name).click();
  await settle();
}
async function show(walletAddress: string | null = null) {
  shown = new WalletZapSetup({ target: document.body, props: { pubkey: ME, walletAddress } });
  shown.$on('published', (e) => published(e.detail));
  shown.$on('done', done);
  await settle();
}

beforeEach(() => {
  for (const f of [...Object.values(m), published, done]) f.mockReset();
  (userPublickey as Writable<string>).set(ME);
  useWallet(1);
  m.profile.mockResolvedValue({ address: null, older: false, names: ['Zoe'] });
  m.existing.mockResolvedValue(null);
  m.free.mockResolvedValue(true);
  m.register.mockImplementation(async (name: string) => `${name}@sats.zap.cooking`);
  // As the real one: reads the profile, signs, and may be stopped after each.
  m.sync.mockImplementation(async (_address: string, _pubkey: string, _ndk: object, stop: Stop) => {
    stop.loaded(now ?? { lud16: (await m.profile()).address });
    whileSigning();
    stop.signed();
    sent();
    return true;
  });
  now = null;
  whileSigning = () => {};
  sent.mockReset();
});
afterEach(() => {
  shown.$destroy();
  document.body.innerHTML = '';
});

it('one press: a free name is registered and put on the profile', async () => {
  m.free.mockImplementation(async (name: string) => name !== 'zoe');
  await show();
  expect(document.querySelector('input')!.value).toBe('zoezaps');
  await press('Turn on zaps');
  expect(m.register).toHaveBeenCalledWith('zoezaps');
  expect(m.sync.mock.calls[0].slice(0, 3)).toEqual(['zoezaps@sats.zap.cooking', ME, {}]);
  expect(sent).toHaveBeenCalledTimes(1);
  expect(text()).toContain('You can get zapped! zoezaps@sats.zap.cooking');
  expect(published).toHaveBeenCalledWith({ address: 'zoezaps@sats.zap.cooking', pubkey: ME });
  await press('Go to my wallet');
  expect(done).toHaveBeenCalledTimes(1);
});

it('registered but not published: says so, and trying again registers nothing new', async () => {
  m.sync.mockRejectedValueOnce(new Error('No relay accepted it.'));
  await show();
  await press('Turn on zaps');
  expect(document.querySelector('[role=alert]')!.textContent).toContain("you can't get zapped");
  expect(published).not.toHaveBeenCalled();
  await press('Turn on zaps');
  expect(m.register).toHaveBeenCalledTimes(1);
  expect(published).toHaveBeenCalledTimes(1);
});

it('an address of another wallet is shown before it is replaced', async () => {
  m.profile.mockResolvedValue({ address: 'zoe@other.com', older: false, names: [] });
  await show('zoe@this.com');
  expect(text()).toContain(
    "Your profile has zoe@other.com. It will be replaced with this wallet's address: zoe@this.com"
  );
  await press('Keep my other address');
  expect(done).toHaveBeenCalled();
  expect(m.sync).not.toHaveBeenCalled();
});

it('the profile could not be read at first: the same, before anything is changed', async () => {
  m.profile.mockRejectedValueOnce(new Error('timeout'));
  await show('zoe@this.com');
  expect(text()).toContain("We couldn't read your profile, so it may already have an address");
  m.profile.mockResolvedValue({ address: 'zoe@other.com', older: false, names: [] });
  await press('Turn on zaps');
  expect(m.sync).not.toHaveBeenCalled();
  expect(text()).toContain('It will be replaced');
  expect(text()).not.toContain("couldn't read your profile");
  await press('Use this address');
  expect(m.sync.mock.calls[0].slice(0, 2)).toEqual(['zoe@this.com', ME]);
  expect(sent).toHaveBeenCalledTimes(1);
});

it('a taken name cannot be used, and is told while typing', async () => {
  await show();
  m.free.mockResolvedValue(false);
  const input = document.querySelector('input')!;
  input.value = 'Júlia S!';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle(450);
  expect(input.value).toBe('julias');
  expect(m.free).toHaveBeenLastCalledWith('julias');
  expect(text()).toContain('Already taken');
  expect(button('Turn on zaps').disabled).toBe(true);
});

it('another account by now: nothing is registered or published', async () => {
  await show();
  (userPublickey as Writable<string>).set('b'.repeat(64));
  await press('Turn on zaps');
  expect(m.register).not.toHaveBeenCalled();
  expect(m.sync).not.toHaveBeenCalled();
});

it('nothing is registered or published until it is accepted', async () => {
  await show();
  await press('Not now');
  expect(done).toHaveBeenCalled();
  expect(m.register).not.toHaveBeenCalled();
  expect(m.sync).not.toHaveBeenCalled();
});

it('a profile that still cannot be read: says so, and nothing is registered or published', async () => {
  m.profile.mockRejectedValue(new Error("Couldn't load your profile"));
  await show();
  await press('Turn on zaps');
  expect(document.querySelector('[role=alert]')!.textContent).toContain("Couldn't load your profile");
  expect(m.register).not.toHaveBeenCalled();
  expect(m.sync).not.toHaveBeenCalled();
});

it('another wallet pays by now: nothing is registered, or what was is not published', async () => {
  await show();
  useWallet(2);
  await press('Turn on zaps');
  expect(text()).toContain("You switched wallets, so your profile wasn't changed.");
  expect(m.register).not.toHaveBeenCalled();
  useWallet(1);
  m.register.mockImplementation(async () => {
    useWallet(2);
    return 'zoe@sats.zap.cooking';
  });
  await press('Turn on zaps');
  expect(m.register).toHaveBeenCalledTimes(1);
  expect(m.sync).not.toHaveBeenCalled();
});

it('an address added in another app meanwhile is shown before it is replaced', async () => {
  await show('zoe@this.com');
  now = { lud16: 'zoe@other.com' };
  await press('Turn on zaps');
  expect(sent).not.toHaveBeenCalled();
  expect(text()).toContain('Your profile has zoe@other.com. It will be replaced');
  expect(text()).toContain('Your profile has changed meanwhile');
  // Changed once more.
  now = { lud16: 'zoe@third.com' };
  await press('Use this address');
  expect(sent).not.toHaveBeenCalled();
  expect(text()).toContain('Your profile has zoe@third.com');
  await press('Use this address');
  expect(sent).toHaveBeenCalledTimes(1);
});

it('the same when a name is picked here: none is registered before', async () => {
  await show();
  m.profile.mockResolvedValue({ address: 'zoe@other.com', older: false, names: [] });
  await press('Turn on zaps');
  expect(m.register).not.toHaveBeenCalled();
  expect(text()).toContain('Your profile has zoe@other.com');
  await press('Use this address');
  expect(sent).toHaveBeenCalledTimes(1);
});

it('another wallet or account by the time it is signed: it does not go out', async () => {
  await show('zoe@this.com');
  whileSigning = () => useWallet(2);
  await press('Turn on zaps');
  expect(sent).not.toHaveBeenCalled();
  expect(published).not.toHaveBeenCalled();
  useWallet(1);
  whileSigning = () => (userPublickey as Writable<string>).set('b'.repeat(64));
  await press('Turn on zaps');
  expect(sent).not.toHaveBeenCalled();
});

it('an older kind of address is mentioned, at first or when it turns up', async () => {
  m.profile.mockResolvedValue({ address: null, older: true, names: [] });
  await show('zoe@this.com');
  expect(text()).toContain('Your profile has an older kind of address, so people can already zap you');
  expect(text()).not.toContain('so people can zap you.');
  shown.$destroy();
  m.profile.mockResolvedValue({ address: null, older: false, names: [] });
  await show('zoe@this.com');
  now = { lud06: 'lnurl1x' };
  await press('Turn on zaps');
  expect(sent).not.toHaveBeenCalled();
  expect(text()).toContain('an older kind of address');
  await press('Use this address');
  expect(sent).toHaveBeenCalledTimes(1);
});
