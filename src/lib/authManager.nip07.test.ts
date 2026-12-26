// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));

import { AuthManager } from './authManager';

const win = window as unknown as { nostr?: unknown };
afterEach(() => {
  delete win.nostr;
  localStorage.clear();
});
const signIn = async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const auth = new AuthManager({} as never);
  const error = await auth.authenticateWithNIP07().then(
    () => '',
    (e: Error) => e.message
  );
  return { error, shown: auth.getState().error, signedIn: auth.getState().isAuthenticated };
};

describe('signing in with an extension', () => {
  it('says so when there is none, and suggests some', async () => {
    const { error, shown } = await signIn();
    expect(error).toContain('not detected');
    expect(error).toContain('Sidecar, Coaster or Alby');
    expect(shown).toBe(error);
  });

  it("says so when it can't sign, instead of failing later", async () => {
    const getPublicKey = vi.fn(async () => 'a'.repeat(64));
    win.nostr = { getPublicKey };
    const { error, signedIn } = await signIn();
    expect(error).toContain("doesn't have what Zap Cooking needs");
    expect(signedIn).toBe(false);
    expect(getPublicKey).not.toHaveBeenCalled();
  });
});
