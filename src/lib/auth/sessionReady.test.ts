import { describe, it, expect, vi, beforeEach } from 'vitest';

const A = 'a1'.repeat(32);
const B = 'b2'.repeat(32);
let resolveCreated: (m: unknown) => void;
let resolveRestored: () => void;
let state = { isAuthenticated: false, publicKey: '' };

vi.mock('$lib/authManager', () => ({
  whenAuthManagerCreated: () => new Promise((r) => (resolveCreated = r))
}));
const { sessionReadyFor } = await import('./sessionReady');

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
