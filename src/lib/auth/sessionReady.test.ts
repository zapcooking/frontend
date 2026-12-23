import { describe, it, expect, vi, beforeEach } from 'vitest';

const A = 'a1'.repeat(32);
const B = 'b2'.repeat(32);
let resolveCreated: (m: unknown) => void;
let resolveRestored: () => void;
let state = { isAuthenticated: false, publicKey: '' };

vi.mock('$lib/authManager', () => ({
  whenAuthManagerCreated: () => new Promise((r) => (resolveCreated = r))
}));
const { sessionReadyFor, whenUnlocked } = await import('./sessionReady');

const manager = () => ({
  whenRestored: () => new Promise<void>((r) => (resolveRestored = r)),
  getState: () => state
});
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  state = { isAuthenticated: false, publicKey: '' };
});

describe('sessionReadyFor', () => {
  it('waits for the auth manager and its restore, then answers ready', async () => {
    let answer: string | undefined;
    void sessionReadyFor(A.toUpperCase()).then((a) => (answer = a));
    await tick();
    expect(answer).toBeUndefined(); // no auth manager yet
    resolveCreated(manager());
    await tick();
    expect(answer).toBeUndefined(); // restore still running
    state = { isAuthenticated: true, publicKey: A };
    resolveRestored();
    await tick();
    expect(answer).toBe('ready');
  });

  it('a restore that settles signed out or on another account is not ready', async () => {
    const p1 = sessionReadyFor(A);
    await tick();
    resolveCreated(manager());
    await tick();
    resolveRestored();
    expect(await p1).toBe('signed-out');

    state = { isAuthenticated: true, publicKey: B };
    const p2 = sessionReadyFor(A);
    await tick();
    resolveCreated(manager());
    await tick();
    resolveRestored();
    expect(await p2).toBe('other-account');
  });
});

describe('whenUnlocked', () => {
  type Listener = (s: typeof state) => void;
  let listeners: Listener[];
  let vault: string;
  /** Starts waiting for A with a session that has finished restoring. */
  const wait = async () => {
    const said = vi.fn();
    const restored = {
      whenRestored: async () => {},
      getState: () => state,
      getVaultStatus: () => vault,
      subscribe: (l: Listener) => {
        listeners.push(l);
        return () => void (listeners = listeners.filter((x) => x !== l));
      }
    };
    void whenUnlocked(A).then(
      () => said('ready'),
      () => said('refused')
    );
    await settle(restored);
    return Object.assign(said, { settle: () => settle(restored) });
  };
  // Each wait for the manager gets its own promise, so answer them all.
  const settle = async (m: unknown) => {
    for (let i = 0; i < 4; i++) {
      resolveCreated(m);
      await tick();
    }
  };
  const become = (next: typeof state) => {
    state = next;
    for (const l of [...listeners]) l(state);
  };
  beforeEach(() => {
    listeners = [];
    vault = 'locked';
  });

  it('goes ahead when already signed in', async () => {
    state = { isAuthenticated: true, publicKey: A };
    expect(await wait()).toHaveBeenCalledWith('ready');
    expect(listeners).toHaveLength(0);
  });

  it('waits for a locked passkey, through cancelled tries, then goes ahead', async () => {
    const said = await wait();
    become({ isAuthenticated: false, publicKey: '' });
    await said.settle();
    expect(said).not.toHaveBeenCalled();
    become({ isAuthenticated: true, publicKey: A });
    await said.settle();
    expect(said.mock.calls).toEqual([['ready']]);
    expect(listeners).toHaveLength(0);
  });

  it('refuses when another account signs in instead', async () => {
    const said = await wait();
    become({ isAuthenticated: true, publicKey: B });
    await said.settle();
    expect(said.mock.calls).toEqual([['refused']]);
  });

  it('refuses at once when signed out with nothing to unlock, or as someone else', async () => {
    vault = 'none';
    expect(await wait()).toHaveBeenCalledWith('refused');
    vault = 'locked';
    state = { isAuthenticated: true, publicKey: B };
    expect(await wait()).toHaveBeenCalledWith('refused');
  });
});
