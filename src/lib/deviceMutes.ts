/**
 * People muted on this device, one list per account. They hide at once, and stay
 * hidden when the relays can't be reached. Never published from here.
 *
 * There used to be one list for every account in the browser. It doesn't say who
 * muted whom, so the first account to use its own list takes all of it.
 */
const SHARED_KEY = 'mutedUsers';
const keyFor = (account: string) => `${SHARED_KEY}:${account}`;

function read(key: string): string[] {
  try {
    const stored = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(stored) ? stored.filter((pk) => typeof pk === 'string') : [];
  } catch {
    return [];
  }
}

export function readDeviceMutes(account: string): string[] {
  if (!account) return [];
  const own = read(keyFor(account));
  const shared = read(SHARED_KEY);
  if (shared.length === 0) return own;
  const all = [...new Set([...own, ...shared])];
  try {
    // Saved before the old one goes: a full disk must not lose anyone's mutes.
    localStorage.setItem(keyFor(account), JSON.stringify(all));
    localStorage.removeItem(SHARED_KEY);
  } catch {
    // Still shared, and tried again on the next read.
  }
  return all;
}

export function setDeviceMute(account: string, pubkey: string, muted: boolean): void {
  if (!account) return;
  const others = readDeviceMutes(account).filter((pk) => pk !== pubkey);
  try {
    localStorage.setItem(keyFor(account), JSON.stringify(muted ? [...others, pubkey] : others));
  } catch {
    // Private mode or a full quota: the mute store still hides them for now.
  }
}
