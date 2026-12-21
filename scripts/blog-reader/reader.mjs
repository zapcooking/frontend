// Reads a blog politely: robots.txt first, one page at a time, and never past its limits.
// read.mjs runs it. fetch and wait are passed in, so the tests never go online.

export const USER_AGENT = 'ZapCookingBot/1.0 (+https://zap.cooking)';
const OUR_NAME = 'zapcookingbot';
const PAUSE_MS = 1500;
const MAX_PAGES = 200;
const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_SITEMAPS = 50;
const MAX_REDIRECTS = 5;
/** This many refusals in a row means the blog doesn't want us. */
const MAX_REFUSALS = 3;

const siteOf = (url) => new URL(url).hostname.replace(/^www\./, '');

// ── robots.txt ───────────────────────────────────────────────────

/** The rules for one robot: its own group if there is one, otherwise everyone's. */
export function parseRobots(text, name = OUR_NAME) {
  const groups = [];
  const sitemaps = [];
  let group = null;
  let naming = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (!line) continue;
    const [key, value] = [line[1].toLowerCase(), line[2]];
    if (key === 'sitemap') sitemaps.push(value);
    else if (key === 'user-agent') {
      if (!naming) groups.push((group = { names: [], rules: [], pauseMs: 0 }));
      group.names.push(value.toLowerCase());
      naming = true;
    } else if (group) {
      naming = false;
      if ((key === 'allow' || key === 'disallow') && value)
        group.rules.push({ allow: key === 'allow', path: value });
      else if (key === 'crawl-delay') group.pauseMs = Math.max(0, Number(value) || 0) * 1000;
    }
  }
  const ours = groups.filter((g) => g.names.includes(name));
  const used = ours.length ? ours : groups.filter((g) => g.names.includes('*'));
  return {
    sitemaps,
    rules: used.flatMap((g) => g.rules),
    pauseMs: Math.max(0, ...used.map((g) => g.pauseMs))
  };
}

function matches(rule, path) {
  const end = rule.endsWith('$');
  const parts = (end ? rule.slice(0, -1) : rule).split('*');
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (const [i, part] of parts.slice(1).entries()) {
    const last = i === parts.length - 2;
    const next = end && last ? path.length - part.length : path.indexOf(part, at);
    if (next < at || !path.startsWith(part, next)) return false;
    at = next + part.length;
  }
  return !end || at === path.length;
}

/** The longest rule that matches wins, and allow wins a tie. */
export function mayRead({ rules }, url) {
  const { pathname, search } = new URL(url);
  let best = { allow: true, path: '' };
  for (const rule of rules)
    if (
      matches(rule.path, pathname + search) &&
      (rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow))
    )
      best = rule;
  return best.allow;
}

// ── Asking for a page ────────────────────────────────────────────

/** Null when it's over the limit. */
async function textOf(response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString('utf8');
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
}

function asker({ fetch, wait, now, site }) {
  const state = { robots: { rules: [] }, pauseMs: PAUSE_MS };
  let last = -Infinity;
  /** { text, url }, or { why } when there's nothing to read. */
  const ask = async (address) => {
    let url = address;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (siteOf(url) !== site) return { why: 'on another website' };
      if (!mayRead(state.robots, url)) return { why: 'not allowed by robots.txt' };
      const left = last + state.pauseMs - now();
      if (left > 0) await wait(left);
      try {
        const response = await fetch(url, {
          headers: { 'User-Agent': USER_AGENT },
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        const { status } = response;
        if (status >= 300 && status < 400 && response.headers.get('location')) {
          await response.body?.cancel();
          url = new URL(response.headers.get('location'), url).href;
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          return { why: `status ${status}`, status };
        }
        const text = await textOf(response);
        return text === null ? { why: 'over 5 MB' } : { text, url };
      } catch (error) {
        return { why: error?.name === 'TimeoutError' ? 'over 20 seconds' : 'no answer' };
      } finally {
        last = now();
      }
    }
    return { why: 'too many redirects' };
  };
  return { ask, state };
}

// ── Finding pages ────────────────────────────────────────────────

const xmlText = (text) =>
  text
    .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&(apos|#0?39);/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
const inside = (xml, tag) => {
  const found = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return found ? xmlText(found[1]) : '';
};
const all = (xml, tag) => xml.match(new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`, 'g')) ?? [];

const NOT_A_POST =
  /\/(category|tag|author|page|feed|shop|cart|wp-content|wp-json)(\/|$)|\.(jpe?g|png|webp|gif|pdf)$/i;

async function findPages(ask, home, robots, site, refused) {
  const pages = new Map();
  const add = (url, date) => {
    try {
      const { href, pathname } = new URL(url, home);
      if (siteOf(href) !== site || pathname === '/' || NOT_A_POST.test(pathname)) return;
      if (!pages.has(href)) pages.set(href, { url: href, date });
    } catch {
      // Not an address.
    }
  };
  const asked = new Set();
  const read = async (queue) => {
    while (queue.length && asked.size < MAX_SITEMAPS && !refused()) {
      const next = queue.shift();
      if (asked.has(next)) continue;
      asked.add(next);
      const { text = '' } = await ask(next);
      for (const sub of all(text, 'sitemap')) queue.push(inside(sub, 'loc'));
      for (const page of all(text, 'url')) add(inside(page, 'loc'), inside(page, 'lastmod'));
    }
  };
  await read(robots.sitemaps.filter((s) => URL.canParse(s)));
  for (const usual of ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml'])
    if (!pages.size) await read([new URL(usual, home).href]);
  if (!pages.size && !refused()) {
    // Its date is when the post came out. It isn't needed: the recipe has its own.
    const { text = '' } = await ask(new URL('/feed/', home).href);
    for (const item of all(text, 'item')) add(inside(item, 'link'), '');
  }
  // Newest first, so the limit leaves out the oldest.
  return [...pages.values()].sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
}

// ── The whole blog ───────────────────────────────────────────────

/**
 * Calls `use(text, page)` for each page, which answers { state: 'read' | 'not a recipe' } or
 * { state: "couldn't read", why }. `pages` is a list to read instead of looking for them.
 */
export async function readBlog({
  home,
  pages,
  use,
  fetch = globalThis.fetch,
  wait = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = Date.now,
  log = () => {}
}) {
  const site = siteOf(home);
  const { ask, state } = asker({ fetch, wait, now, site });
  const result = { home, stopped: '', found: 0, pages: [] };

  const robots = await ask(new URL('/robots.txt', home).href);
  // No such file means no rules. Anything else that fails means we don't know them.
  if (robots.text === undefined && ![404, 410].includes(robots.status))
    return { ...result, stopped: `couldn't read robots.txt: ${robots.why}` };
  state.robots = parseRobots(robots.text ?? '');
  state.pauseMs = Math.max(PAUSE_MS, state.robots.pauseMs);

  // Sitemaps and the feed count too: a refusal is a refusal.
  let refusals = 0;
  const askOnce = async (url) => {
    const answer = await ask(url);
    refusals = [401, 403].includes(answer.status) ? refusals + 1 : 0;
    if (answer.status === 429 || refusals === MAX_REFUSALS) result.stopped = 'the blog refused us';
    return answer;
  };
  const refused = () => result.stopped !== '';

  const list = pages ?? (await findPages(askOnce, home, state.robots, site, refused));
  result.found = list.length;
  for (const page of list.slice(0, MAX_PAGES)) {
    if (refused()) break;
    const answer = await askOnce(page.url);
    const entry = { url: page.url };
    if (answer.text === undefined)
      Object.assign(entry, { state: "couldn't read", why: answer.why });
    else Object.assign(entry, use(answer.text, { url: answer.url, date: page.date }));
    result.pages.push(entry);
    log(entry);
  }
  if (!result.stopped && list.length > MAX_PAGES) result.stopped = `stopped at ${MAX_PAGES} pages`;
  return result;
}
