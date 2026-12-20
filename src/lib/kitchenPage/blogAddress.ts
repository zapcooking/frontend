/**
 * What a cook puts on their blog's homepage to show it's theirs: a link to their page, or a
 * code in the header. The browser shows both, and the server looks for them.
 */
import { sha256Hex } from '$lib/nip98';

export const BLOG_CODE_NAME = 'zapcooking-blog';

/** The plain and www versions of a hostname are the same blog. */
export const siteOf = (host: string) => (/^www\..+\./.test(host) ? host.slice(4) : host);

export type BlogAddress =
  | { ok: true; url: string; host: string; site: string }
  /** `path`: an address inside a website, such as site.com/@name. Those aren't supported yet. */
  | { ok: false; reason: 'invalid' | 'path' };

/** At least two parts, and the last starts with a letter, so an IP address isn't one. */
const HOST_RE =
  /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The homepage of the blog at the address someone typed. */
export function blogAddress(typed: string): BlogAddress {
  const text = typed.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !HOST_RE.test(url.hostname)
  )
    return { ok: false, reason: 'invalid' };
  if (url.pathname !== '/') return { ok: false, reason: 'path' };
  return {
    ok: true,
    url: `${url.protocol}//${url.hostname}/`,
    host: url.hostname,
    site: siteOf(url.hostname)
  };
}

export const blogLink = (name: string) => `https://zap.cooking/kitchen/${name}`;

/**
 * One account's code for one blog. It isn't a secret: it proves something because only the
 * blog's owner can put it in the blog's header.
 */
export const blogCode = async (pubkey: string, site: string) =>
  (await sha256Hex(new TextEncoder().encode(`${BLOG_CODE_NAME}:${pubkey}:${site}`))).slice(0, 32);

export const linkHtml = (name: string) =>
  `<a href="${blogLink(name)}" rel="me">My recipes on Zap Cooking</a>`;
export const codeHtml = (code: string) => `<meta name="${BLOG_CODE_NAME}" content="${code}">`;
