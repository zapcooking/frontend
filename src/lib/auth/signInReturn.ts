/**
 * Sign-in should bring people back to the page they opened. `signInPath` sends
 * a signed-out visitor to /login and remembers the page; `safeRedirect` reads
 * that back.
 */
// Only the parsing matters: the address itself is never used.
const HERE = 'https://here.invalid';

/** `/login`, set to return to this page with its query and hash. */
export function signInPath(from: Pick<URL, 'pathname' | 'search' | 'hash'> = window.location) {
  return `/login?redirect=${encodeURIComponent(from.pathname + from.search + from.hash)}`;
}

/**
 * The page to return to, or null unless it's one on this site. Anyone can write
 * a link with `?redirect=`, so it's read the way a browser would read it:
 * `//other.site`, `/\other.site` and `/<tab>/other.site` all leave this site.
 */
export function safeRedirect(value: string | null): string | null {
  if (!value?.startsWith('/')) return null;
  let url: URL;
  try {
    url = new URL(value, HERE);
  } catch {
    return null;
  }
  // `/..//other.site` stays here when read once, but leaves when read again.
  if (url.origin !== HERE || url.pathname.startsWith('//')) return null;
  // Signed in already, so the sign-in page would only be a dead end.
  if (/^\/login\/?$/.test(url.pathname)) return null;
  return url.pathname + url.search + url.hash;
}
