// @vitest-environment jsdom
/** Choosing and changing a zap.cooking name: the page after payment, and the Membership page. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProfileState } from '$lib/profileStore';
import type { ProfileStep } from '$lib/nip05Service';

const ME = 'a1b2c3d4'.repeat(8);
const SHORT = 'a1b2c3d4@zap.cooking';

const app = vi.hoisted(() => ({
  goto: vi.fn(),
  add: vi.fn(),
  claims: [] as string[],
  profile: undefined as any,
  page: undefined as any
}));
// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: app.goto }));
vi.mock('$app/stores', async () => {
  const { writable } = await import('svelte/store');
  app.page = writable({ url: new URL('https://zap.cooking/') });
  return { page: app.page };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a1b2c3d4'.repeat(8)) };
});
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: async () => 'Nostr x' }));
vi.mock('$lib/profileStore', async () => {
  const { writable } = await import('svelte/store');
  app.profile = writable({ status: 'loading' });
  return { profileFor: () => app.profile, nameLabelFor: () => ({ kind: 'skeleton' }) };
});
vi.mock('$lib/profileCache', () => ({ profileCacheManager: {} }));
vi.mock('$lib/profileResolver', () => ({}));
vi.mock('$lib/ownKind0', () => ({}));
vi.mock('$lib/stores/membershipStatus', () => ({ refreshMembership: vi.fn() }));
vi.mock('$lib/nip05Service', async (real: () => Promise<object>) => ({
  ...(await real()),
  addNameToProfile: app.add
}));
vi.mock(
  '../../components/ContinueAsChip.svelte',
  async () => import('../../test/ContinueStub.svelte')
);
vi.mock('../../components/CustomAvatar.svelte', async () => import('../../test/Nothing.svelte'));
vi.mock('../../components/CustomName.svelte', async () => import('../../test/Nothing.svelte'));

import { userPublickey } from '$lib/nostr';
import { lockedVaultPubkey } from '$lib/auth/lockedVault';
import Confirmation from './confirmation/+page.svelte';
import MembersPage from './MembersPage.svelte';

/** What our server says. `name` undefined means it can't say. */
let server: { name?: string | null; builtIn?: boolean; taken: string[]; claim: () => Response };
let checking: Promise<void> | undefined;
let open: { $destroy(): void } | undefined;

const until = (check: () => unknown) => vi.waitFor(() => expect(check()).toBeTruthy(), 2000);
const settled = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const says = (what: string) => until(() => text().includes(what));
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)!;
const box = () => document.querySelector<HTMLInputElement>('input')!;
const type = (value: string) => {
  box().value = value;
  box().dispatchEvent(new Event('input', { bubbles: true }));
};
const takenOnSave = () => Response.json({ success: false, error: 'Username is not available' });
const LOCKED = 'Unlock with your passkey, then try again.';
/** The member's passkey login is locked. Our pretend signer would still sign, so a send shows. */
const lock = () => lockedVaultPubkey.set(ME);
const cancelUnlock = () => userPublickey.set('');
const unlock = () => {
  lockedVaultPubkey.set(null);
  userPublickey.set(ME);
};
const noAnswer = () => Response.json({ success: false, error: 'pq: x' }, { status: 500 });
const profile = (fields: object): ProfileState => ({
  status: 'found',
  profile: { pubkey: ME, ...fields } as never
});

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  unlock();
  server = { name: null, taken: [], claim: () => Response.json({}) };
  checking = undefined;
  app.goto.mockClear();
  app.add.mockReset().mockResolvedValue({ status: 'added' } satisfies ProfileStep);
  app.claims = [];
  app.profile.set({ status: 'loading' });
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
  Element.prototype.animate ??= (() => ({ cancel() {}, finished: Promise.resolve() })) as never;
  server.claim = () => {
    const username = app.claims.at(-1);
    return Response.json({ success: true, username, nip05: `${username}@zap.cooking` });
  };
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'https://zap.cooking');
    if (url.pathname === '/api/nip05/name') {
      const { name, builtIn } = server;
      if (name === undefined) return Response.json({}, { status: 503 });
      return Response.json({ name, builtIn });
    }
    if (url.pathname === '/api/nip05/check-availability') {
      await checking;
      const wanted = url.searchParams.get('username')!;
      if (wanted === 'broken') return Response.json({}, { status: 500 });
      return Response.json({ available: !server.taken.includes(wanted) });
    }
    if (url.pathname === '/api/nip05/claim') {
      app.claims.push(JSON.parse(init!.body as string).username);
      return server.claim();
    }
    throw new Error(`Unexpected: ${url}`);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  open?.$destroy();
  open = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the page after payment', () => {
  const visit = (extra = '') => {
    app.page.set({
      url: new URL(
        `https://zap.cooking/membership/confirmation?payment_method=lightning&tier=cook${extra}`
      )
    });
    open = new Confirmation({ target: document.body });
  };

  it('fills in their profile name when it is free, and saves nothing by itself', async () => {
    app.profile.set(profile({ name: 'Zap Cooking', nip05: '' }));
    visit();
    await until(() => box()?.value === 'zap_cooking');
    await until(() => button('Choose zap_cooking@zap.cooking'));
    expect(app.claims).toEqual([]);
    button('Choose zap_cooking@zap.cooking').click();
    await says("You're all set!");
    await until(() => app.add.mock.calls.length === 1);
    expect(app.add.mock.calls[0].slice(1)).toEqual([ME, 'zap_cooking@zap.cooking', undefined]);
    await says('Your name is on your profile.');
    expect(app.claims).toEqual(['zap_cooking']);
  });

  for (const [why, name] of [
    ['taken', 'una'],
    ['reserved', 'Cheffy'],
    ['not checked', 'broken'],
    ['too short', 'S']
  ])
    it(`leaves the box empty, without an error, when their name is ${why}`, async () => {
      server.taken = ['una'];
      app.profile.set(profile({ name }));
      visit();
      await until(box);
      await settled(60);
      expect(box().value).toBe('');
      expect(document.querySelector('[class*=error]')).toBeNull();
      expect(document.querySelector('.preview-check')).toBeNull();
      expect(text()).toContain('yourname@zap.cooking');
      expect(button('Type a name above').disabled).toBe(true);
    });

  it('never replaces what they typed, or cleared, while it was looking', async () => {
    let ready = () => {};
    checking = new Promise((r) => (ready = r));
    app.profile.set(profile({ name: 'una' }));
    visit();
    await until(box);
    type('mine');
    ready();
    await settled();
    expect(box().value).toBe('mine');
    open!.$destroy();
    document.body.innerHTML = '';
    checking = new Promise((r) => (ready = r));
    visit();
    await until(box);
    type('m');
    type('');
    ready();
    await settled();
    expect(box().value).toBe('');
  });

  it('treats a name that was taken before the save like any taken name', async () => {
    app.profile.set(profile({ name: 'una' }));
    visit();
    await until(() => button('Choose una@zap.cooking'));
    const works = server.claim;
    server.claim = takenOnSave;
    button('Choose una@zap.cooking').click();
    await says('That name is taken. Try another.');
    expect(text()).not.toContain('Available!');
    expect(button('Type a name above').disabled).toBe(true);
    // Typed again, it's checked again, though it was free when we suggested it.
    server.taken = ['una'];
    type('un');
    type('una');
    await settled(500);
    await says('That name is taken. Try another.');
    server.claim = works;
    type('una_cooks');
    await until(() => button('Choose una_cooks@zap.cooking'));
    button('Choose una_cooks@zap.cooking').click();
    await says("You're all set!");
    expect(app.claims).toEqual(['una', 'una_cooks']);
  });

  it('shows the tick only for a name that is available', async () => {
    const tick = () => document.querySelector('.preview-check');
    server.taken = ['una'];
    visit();
    await until(box);
    type('una');
    expect(tick()).toBeNull();
    await says('That name is taken. Try another.');
    expect(tick()).toBeNull();
    type('broken');
    await says('We couldn’t check that name. Try again.');
    expect(tick()).toBeNull();
    type('una_cooks');
    await says('Available!');
    expect(tick()).not.toBeNull();
    server.claim = noAnswer;
    button('Choose una_cooks@zap.cooking').click();
    await says('We couldn’t save your name. Try again.');
    expect(tick()).toBeNull();
  });

  it("doesn't call a name taken when it may be theirs from a save without an answer", async () => {
    visit();
    await until(box);
    type('una');
    await until(() => button('Choose una@zap.cooking'));
    const works = server.claim;
    server.claim = noAnswer;
    button('Choose una@zap.cooking').click();
    await says('We couldn’t save your name. Try again.');
    server.taken = ['una'];
    type('un');
    type('una');
    await settled(500);
    expect(text()).toContain('We couldn’t save your name. Try again.');
    expect(text()).not.toContain('That name is taken');
    // It was somebody else after all.
    server.claim = takenOnSave;
    button('Choose una@zap.cooking').click();
    await says('That name is taken. Try another.');
    type('un');
    type('una');
    await settled(500);
    expect(text()).toContain('That name is taken. Try another.');
    server.claim = works;
    type('una_cooks');
    await until(() => button('Choose una_cooks@zap.cooking'));
  });

  it('keeps the button on after any other failed save', async () => {
    visit();
    await until(box);
    type('una');
    await until(() => button('Choose una@zap.cooking'));
    server.claim = () => Response.json({ success: false, error: 'pq: x' }, { status: 500 });
    button('Choose una@zap.cooking').click();
    await says('We couldn’t save your name. Try again.');
    expect(button('Choose una@zap.cooking').disabled).toBe(false);
  });

  it('says so when the short name is taken, and leaves the typed one alone', async () => {
    visit();
    await until(box);
    type('una');
    await until(() => button('Choose una@zap.cooking'));
    server.claim = takenOnSave;
    button(`Use ${SHORT} for now`).click();
    await says('That name is taken. Try another.');
    expect(button('Choose una@zap.cooking').disabled).toBe(false);
  });

  it('can use the short name for now', async () => {
    visit();
    await until(() => button(`Use ${SHORT} for now`));
    button(`Use ${SHORT} for now`).click();
    await says("You're all set!");
    expect(app.claims).toEqual(['a1b2c3d4']);
  });

  it('asks to unlock a locked passkey, keeps the typed name, and sends nothing by itself', async () => {
    visit();
    await until(box);
    type('una');
    await until(() => button('Choose una@zap.cooking'));
    lock();
    await settled();
    for (const choice of ['Choose una@zap.cooking', `Use ${SHORT} for now`]) {
      button(choice).click();
      await says(LOCKED);
      expect(button('Continue')).toBeDefined();
      cancelUnlock();
      await settled();
      expect(text()).toContain(LOCKED);
      expect(button(`Use ${SHORT} for now`)).toBeDefined();
      unlock();
      await until(() => !text().includes(LOCKED));
      expect(button('Continue')).toBeUndefined();
      expect(box().value).toBe('una');
      expect(app.claims).toEqual([]);
      lock();
      await settled();
    }
    unlock();
    await settled();
    button('Choose una@zap.cooking').click();
    await says("You're all set!");
    expect(app.claims).toEqual(['una']);
  });

  it('keeps "Add to profile" there when an unlock is cancelled', async () => {
    server.name = 'una';
    visit();
    await until(() => button('Add to profile'));
    lock();
    await settled();
    button('Add to profile').click();
    await says(LOCKED);
    cancelUnlock();
    await settled();
    expect(text()).toContain(LOCKED);
    expect(app.add).not.toHaveBeenCalled();
  });

  it('can be left without choosing', async () => {
    visit();
    await until(() => button('Not now'));
    button('Not now').click();
    expect(app.goto).toHaveBeenCalledWith('/explore');
    expect(app.claims).toEqual([]);
  });

  it("doesn't ask someone who has a name, whatever the address says", async () => {
    server.name = 'ana';
    visit('&nip05_username=someone_else&can_choose_name=true');
    await says('Checking for your zap.cooking name…');
    await says('ana@zap.cooking');
    expect(box()).toBeNull();
    expect(app.add).not.toHaveBeenCalled(); // Not until they press it.
  });

  it("doesn't ask when we can't find out, or they can't choose here", async () => {
    server.name = undefined;
    visit();
    await until(() => button('Start Cooking →'));
    expect(box()).toBeNull();
    open!.$destroy();
    server.name = null;
    visit('&can_choose_name=false');
    await until(() => button('Start Cooking →'));
    expect(box()).toBeNull();
  });

  it('asks before replacing an address from another site', async () => {
    const other = 'seth@example.com';
    app.add.mockResolvedValue({ status: 'ask', other });
    visit();
    await until(box);
    type('seth_s');
    await until(() => button('Choose seth_s@zap.cooking'));
    button('Choose seth_s@zap.cooking').click();
    await says(`Your profile shows ${other}. Replace it with seth_s@zap.cooking?`);
    button(`Keep ${other}`).click();
    await says(`seth_s@zap.cooking is yours. Your profile still shows ${other}.`);
    expect(app.add).toHaveBeenCalledTimes(1);
  });

  it('tries only the profile again', async () => {
    app.add.mockResolvedValueOnce({ status: 'ask', other: 'seth@example.com' });
    app.add.mockResolvedValueOnce({ status: 'failed' });
    visit();
    await until(() => button(`Use ${SHORT} for now`));
    button(`Use ${SHORT} for now`).click();
    await until(() => button('Replace'));
    button('Replace').click();
    await says(`${SHORT} is yours, but we couldn’t add it to your profile.`);
    button('Try again').click();
    await says('Your name is on your profile.');
    expect(app.claims).toHaveLength(1);
    expect(app.add.mock.calls.map((call: unknown[]) => call[3])).toEqual([
      undefined,
      'seth@example.com',
      'seth@example.com'
    ]);
  });
});

describe('the Membership page', () => {
  const visit = () => {
    const status = { active: true, tier: 'cook_plus' } as const;
    open = new MembersPage({ target: document.body, props: { pubkey: ME, status } });
  };
  const choose = async (name: string) => {
    await until(box);
    type(name);
    await says('Available!');
    button('Choose this name').click();
  };

  it('changes a name, shows the new one at once, and adds it to the profile', async () => {
    server.name = 'a1b2c3d4';
    app.profile.set(profile({ nip05: SHORT }));
    visit();
    await says(`Your zap.cooking name: ${SHORT}`);
    expect(button('Add to profile')).toBeUndefined();
    const change = button('Change name');
    change.focus();
    change.click();
    await says('Change your zap.cooking name');
    expect(text()).toContain(
      `${SHORT} will stop working, and so will links that use it. Nobody else can take it.`
    );
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    expect(dialog.contains(document.activeElement)).toBe(true);
    await choose('una');
    await says('Your name is set');
    await says('Your name is on your profile.');
    expect(text()).toContain('Your zap.cooking name: una@zap.cooking');
    expect(app.claims).toEqual(['una']);

    // Our server can still say the old name when they come back.
    open!.$destroy();
    document.body.innerHTML = '';
    visit();
    await says('Your zap.cooking name: una@zap.cooking');
  });

  it('keeps the window open on a failure, and says which name they have', async () => {
    server.name = 'ana';
    visit();
    await until(() => button('Change name'));
    button('Change name').click();
    server.claim = () => Response.json({ success: false, error: 'new' }, { status: 400 });
    await choose('una');
    await says('We couldn’t change your name. You’re still ana@zap.cooking. Try again.');
    // After a save without an answer, we don't know any more.
    server.claim = () => Response.json({ success: false, error: 'pq: x' }, { status: 500 });
    button('Choose this name').click();
    await says('We couldn’t save your name. Try again.');
    server.claim = () => Response.json({ success: false, error: 'new' }, { status: 400 });
    button('Choose this name').click();
    await until(() => app.claims.length === 3);
    await settled();
    expect(text()).toContain('We couldn’t save your name. Try again.');
    expect(text()).toContain('Your zap.cooking name: ana@zap.cooking');
  });

  it("doesn't call a name taken when it may be theirs from a save without an answer", async () => {
    visit();
    await until(() => button('Choose a name'));
    button('Choose a name').click();
    const works = server.claim;
    server.claim = noAnswer;
    await choose('una');
    await says('We couldn’t save your name. Try again.');
    server.taken = ['una'];
    type('un');
    type('una');
    await settled(60);
    expect(text()).toContain('We couldn’t save your name. Try again.');
    server.claim = takenOnSave;
    button('Choose this name').click();
    await says('That name is taken. Try another.');
    type('un');
    type('una');
    await settled(60);
    expect(text()).toContain('That name is taken. Try another.');
    server.taken = [];
    type('una_b');
    await says('Available!');
    server.claim = noAnswer;
    button('Choose this name').click();
    await says('We couldn’t save your name. Try again.');
    server.taken = ['una_b'];
    server.claim = works;
    await choose('una_c');
    await says('Your name is set');
    // Now we know which name they have.
    button('Continue').click();
    await until(() => button('Change name'));
    button('Change name').click();
    await until(box);
    type('una_b');
    await says('That name is taken. Try another.');
  });

  it('turns the button off when the name was taken before the save', async () => {
    visit();
    await until(() => button('Choose a name'));
    button('Choose a name').click();
    server.claim = takenOnSave;
    await choose('una');
    await says('That name is taken. Try another.');
    expect(text()).not.toContain('Available!');
    expect(button('Choose this name').disabled).toBe(true);
    type('una_cooks');
    await says('Available!');
    expect(button('Choose this name').disabled).toBe(false);
  });

  it("says it's already theirs, not that it's taken", async () => {
    server.name = 'ana';
    visit();
    await until(() => button('Change name'));
    button('Change name').click();
    await until(box);
    type('ana');
    await says('That’s already your name.');
  });

  it('asks to unlock a locked passkey, keeps the typed name, and sends nothing by itself', async () => {
    server.name = 'ana';
    lock();
    visit();
    await until(() => button('Change name'));
    button('Change name').click();
    await choose('una');
    await says(LOCKED);
    expect(text()).not.toContain('Your name is set');
    button('Continue').focus();
    unlock();
    await until(() => !text().includes(LOCKED));
    await settled();
    expect(button('Continue')).toBeUndefined();
    expect(box().value).toBe('una');
    expect(document.activeElement).toBe(button('Choose this name'));
    expect(app.claims).toEqual([]);
    button('Choose this name').click();
    await says('Your name is set');
    expect(app.claims).toEqual(['una']);
  });

  it('asks to unlock before adding the name, then waits for another press', async () => {
    server.name = 'una';
    app.profile.set(profile({ nip05: SHORT }));
    lock();
    visit();
    await until(() => button('Add to profile'));
    button('Add to profile').click();
    await says(LOCKED);
    unlock();
    await until(() => button('Add to profile'));
    await settled();
    expect(text()).not.toContain(LOCKED);
    expect(app.add).not.toHaveBeenCalled();
    app.add.mockResolvedValue({ status: 'ask', other: 'seth@example.com' });
    button('Add to profile').click();
    await until(() => button('Replace'));
    // The same when it locks again later: they still have to agree to replace the other address.
    lock();
    await settled();
    button('Replace').click();
    await says(LOCKED);
    unlock();
    await until(() => button('Replace'));
    expect(app.add).toHaveBeenCalledTimes(1);
  });

  it('asks to unlock when we only find out that it is locked while adding', async () => {
    server.name = 'una';
    app.profile.set(profile({ nip05: SHORT }));
    visit();
    await until(() => button('Add to profile'));
    app.add.mockImplementation(async () => {
      lock();
      await settled();
      return { status: 'failed' };
    });
    button('Add to profile').click();
    await says(LOCKED);
    expect(button('Continue')).toBeDefined();
  });

  it('offers a name to someone who has none', async () => {
    visit();
    await says('You haven’t chosen your zap.cooking name yet.');
    button('Choose a name').click();
    await says('Your name comes with your Cook+ membership.');
    expect(text()).not.toContain('will stop working');
  });

  it("shows nothing about names when it can't find out", async () => {
    server.name = undefined;
    visit();
    await settled(50);
    expect(text()).toContain('Cook with it');
    expect(text()).not.toMatch(/zap\.cooking name:|Choose a name|Change name/);
  });

  it("has no change button for a name that's built into the website", async () => {
    Object.assign(server, { name: 'seth', builtIn: true });
    visit();
    await says('Your zap.cooking name: seth@zap.cooking');
    expect(button('Change name')).toBeUndefined();
  });

  it('offers to add the name when the profile has an older one, and says when it is there', async () => {
    server.name = 'una';
    app.profile.set(profile({ nip05: SHORT }));
    visit();
    await until(() => button('Add to profile'));
    app.add.mockImplementation(async () => {
      app.profile.set(profile({ nip05: 'una@zap.cooking' }));
      return { status: 'added' };
    });
    button('Add to profile').click();
    await says('Your name is on your profile.');
    app.profile.set(profile({ nip05: 'seth@example.com' }));
    open!.$destroy();
    document.body.innerHTML = '';
    visit();
    await says('Your zap.cooking name: una@zap.cooking');
    expect(button('Add to profile')).toBeUndefined();
  });
});
