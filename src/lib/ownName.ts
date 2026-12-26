/**
 * The signed-in member's own zap.cooking name.
 *
 * Our server can answer with an old name for a few minutes after a change, so a name saved in
 * this browser is remembered until that has passed.
 */
export type OwnName =
  | {
      known: true;
      name: string | null;
      /** Kept in our code: it can't be changed. */ builtIn: boolean;
    }
  | { known: false };

const KEY = 'zc_saved_name';
/** Longer than the five minutes a lookup is kept in handleDirectory.server.ts. */
const KEEP_MS = 6 * 60 * 1000;
const TIMEOUT_MS = 8000;

export function rememberOwnName(pubkey: string, name: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ pubkey, name, until: Date.now() + KEEP_MS }));
  } catch {
    // Storage is off or full: the page still has the name while it's open.
  }
}

function rememberedName(pubkey: string): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (saved?.pubkey !== pubkey || typeof saved.name !== 'string') return null;
    return Date.now() < saved.until ? saved.name : null;
  } catch {
    return null;
  }
}

/** `known: false` when we couldn't find out. Then never say they have no name. */
export async function lookupOwnName(pubkey: string): Promise<OwnName> {
  const saved = rememberedName(pubkey);
  if (saved) return { known: true, name: saved, builtIn: false };
  try {
    const res = await fetch(`/api/nip05/name?pubkey=${pubkey}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) return { known: false };
    const answer = await res.json();
    if (answer?.name !== null && typeof answer?.name !== 'string') return { known: false };
    return { known: true, name: answer.name, builtIn: answer.builtIn === true };
  } catch {
    return { known: false };
  }
}
