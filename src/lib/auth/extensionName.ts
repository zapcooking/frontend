/**
 * Which browser extension, or app with its own browser, signs here (NIP-07), by
 * name. For display only: any script on the page can fake it. Nothing here
 * calls the extension, so nothing here can make it ask the user for anything.
 */

/** Extensions built on nos2x's provider set no marker, but the source of their
 *  `window.nostr._call` holds the tag they put on their messages. */
const NOS2X_STYLE: Record<string, string> = {
  nos2x: 'nos2x',
  'nos2x-fox': 'nos2x-fox',
  frost2x: 'frost2x',
  horse: 'horse',
  'aka-profiles': 'AKA Profiles',
  nostrconnect: 'Nostr Connect'
};
const NOS2X_TAG = new RegExp(
  `(?:\\[|\\bext:\\s*["'\`])(${Object.keys(NOS2X_STYLE).join('|')})[:"'\`]`
);

/** What signing in needs: an extension without these can't be used here. */
export function canSignIn(nostr: any): boolean {
  return typeof nostr?.getPublicKey === 'function' && typeof nostr?.signEvent === 'function';
}

/** The extension behind `window.nostr`, or null if there is none or it isn't known. */
export function detectExtensionName(win: any = globalThis.window): string | null {
  try {
    const nostr = win?.nostr;
    if (!canSignIn(nostr)) return null;

    // Markers on the signer itself come first.
    if (nostr.isSidecar === true) return 'Sidecar';
    if (nostr.isCoaster === true) return 'Coaster';
    if (typeof nostr._call === 'function') {
      const tag = NOS2X_TAG.exec(Function.prototype.toString.call(nostr._call))?.[1];
      if (tag) return NOS2X_STYLE[tag];
    }

    // `window.alby` alone is not enough: another extension may own `window.nostr`.
    if (win.alby && typeof nostr.signSchnorr === 'function' && typeof nostr.on === 'function') {
      return 'Alby';
    }

    // Not an extension: Amethyst's own browser, which signs with the account
    // signed in to the app.
    if (win.__amethystBrowserExtras) return 'Amethyst';

    // Older versions of Sidecar and Coaster marked only their WebLN provider.
    if (win.webln?.isSidecar === true) return 'Sidecar';
    if (win.webln?.isCoaster === true) return 'Coaster';
  } catch {
    // Something on the page made these unreadable: unnamed, then.
  }
  return null;
}

/**
 * Tells the name now if there is one, or once an extension that loads late has
 * arrived. Gives up after a while. Returns a function that stops it.
 */
export function watchExtensionName(tell: (name: string) => void, forMs = 10_000): () => void {
  const look = () => {
    const name = detectExtensionName();
    if (name) tell(name);
    return !!name;
  };
  if (look()) return () => {};
  const until = Date.now() + forMs;
  const timer = setInterval(() => {
    if (look() || Date.now() >= until) clearInterval(timer);
  }, 250);
  return () => clearInterval(timer);
}
