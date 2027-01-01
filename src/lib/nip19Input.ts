/**
 * Reading a NIP-19 identifier that a human pasted.
 *
 * Every client renders references as `nostr:nevent1…` — NIP-21's URI form —
 * so that is what lands on the clipboard and that is what people paste into
 * a search box. The bare bech32 the app checks for is the exception, not the
 * rule. This normalizes the input once so each surface can stop
 * hand-rolling `.replace('nostr:', '')`, which the codebase had four
 * slightly different copies of.
 */
import { nip19 } from 'nostr-tools';

/** Where a pasted identifier should take the reader. */
export type Nip19Target =
  | { kind: 'note'; id: string; path: string }
  | { kind: 'profile'; id: string; path: string }
  | { kind: 'address'; id: string; path: string };

/**
 * Where an addressable event (`naddr`) is shown, by its kind.
 *
 * An naddr is only a pointer: the kind says what the thing is, and each kind
 * has its own page. Sending every naddr to the recipe page (as search once
 * did) works for recipes and fails for everything else, because that page
 * queries for a recipe kind only.
 *
 * Kinds with their own page get it. Everything else — including 30023,
 * which is a recipe OR an article and can only be told apart by reading the
 * event — goes to the recipe page, which hands an article on to `/r/` once it
 * has loaded it (see `routeForLoadedAddress` in `$lib/addressRoute`).
 *
 * NIP-71 video (21/22/34235/34236) goes to the generic `/{naddr}` note page,
 * which renders video kinds itself (player, title, hashtag chips) — Jumble's
 * shape, and the plan's URL question ("`/v/{naddr}` vs the generic
 * `/{naddr}`") is settled on the generic path for that reason.
 */
export function addressPath(kind: number, naddr: string): string {
  switch (kind) {
    case 30311: // NIP-53 live stream
      return `/live/${naddr}`;
    case 30004: // curation set / recipe pack
      return `/pack/${naddr}`;
    case 30001: // categorized bookmark list / cookbook
      return `/my-kitchen/${naddr}`;
    case 21: // NIP-71 video
    case 22: // NIP-71 short
    case 34235: // addressable video (diVine)
    case 34236: // addressable short (diVine)
      return `/${naddr}`;
    default:
      return `/recipe/${naddr}`;
  }
}

/**
 * Strip NIP-21's URI scheme, in either spelling.
 *
 * `web+nostr:` is the registered-handler form some clients write, and both
 * arrive with arbitrary case from copy buttons.
 */
export function stripNostrPrefix(input: string): string {
  return (input || '')
    .trim()
    .replace(/^(?:web\+)?nostr:\/{0,2}/i, '')
    .trim();
}

/**
 * True when the text holds a bech32 secret key anywhere: plain (`nsec1…`) or
 * password-encrypted (`ncryptsec1…`, NIP-49), in any casing, on its own, after
 * other words, or right behind `nostr:` or an at sign. It looks for the prefix
 * plus one more character instead of decoding, so a truncated or mangled paste
 * is refused too. No other identifier can contain the prefix: `1` is not a
 * bech32 data character.
 *
 * The same key without its first letter (`sec1…`, `cryptsec1…`) counts too, but
 * only when at least 20 bech32 data characters follow, so ordinary words that
 * happen to contain `sec1` still search.
 *
 * A raw 64-hex secret key is deliberately not detected: hex is
 * indistinguishable from a public key or event id, and refusing every hex
 * string would break legitimate searches.
 *
 * The people, recipe, note and GIF searches check this first: search text goes into
 * the address bar and to search services, and a key belongs in neither.
 */
export function isSecretKeyInput(input: string): boolean {
  return /n(?:crypt)?sec1[a-z0-9]|sec1[ac-hj-np-z02-9]{20}/i.test(input || '');
}

/**
 * Resolve pasted text to somewhere the app can navigate, or null when it is
 * an ordinary search term.
 *
 * Decoding rather than prefix-matching: `nevent1` followed by junk is not an
 * identifier, and sending it somewhere as though it were produces a page
 * that can only fail.
 */
export function parseNip19Input(input: string): Nip19Target | null {
  const value = stripNostrPrefix(input);
  if (!value) return null;

  // Never route on a secret key, and never echo one back into a URL.
  if (isSecretKeyInput(value)) return null;

  try {
    const decoded = nip19.decode(value);
    switch (decoded.type) {
      case 'note':
      case 'nevent':
        return { kind: 'note', id: value, path: `/${value}` };
      case 'npub':
      case 'nprofile':
        return { kind: 'profile', id: value, path: `/user/${value}` };
      case 'naddr':
        return { kind: 'address', id: value, path: addressPath(decoded.data.kind, value) };
      default:
        return null;
    }
  } catch {
    return null;
  }
}
