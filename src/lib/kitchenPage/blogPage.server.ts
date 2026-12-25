/**
 * Opens a blog's homepage, and only that, and looks for a cook's proof in it. It says who it
 * is and never tries to get past a block.
 */
import { defaultTreeAdapter, html as html5, Parser, type DefaultTreeAdapterTypes } from 'parse5';
import { cappedText } from '$lib/reads/nip05Verify.server';
import { fetchWithSsrfGuard } from '$lib/urlGuard.server';
import { BLOG_CODE_NAME, siteOf } from './blogAddress';

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
/**
 * Some pages take the parser minutes, made that way on purpose. Real ones are far below all
 * three: browsers stop at about 500 levels, a very long page has around 20,000 elements, and
 * few tags have even 50 attributes.
 */
const MAX_DEPTH = 500;
/** Elements, comments, and repeats of <html> and <body>. */
const MAX_PARTS = 100_000;
const MAX_ATTRIBUTES = 500;
/**
 * How deep it is after each piece, added up. Every tag can make the parser look through all
 * the levels it's in. Enough for 5 MB at 80 levels deep; real pages stay below 40.
 */
const MAX_TOTAL_DEPTH = 100_000;
/** How much to read before looking at the tag we're in the middle of. */
const PIECE = 4096;

export type Homepage =
  | { state: 'page'; url: string; html: string }
  /** It refused us, or wants to know whether we're human. */
  | { state: 'blocked' }
  /** It sends visitors somewhere we don't follow. */
  | { state: 'moved'; to: string }
  | { state: 'failed' };

class Moved extends Error {
  constructor(readonly to: URL) {
    super('moved');
  }
}

/** Only from http to https, or between the plain and www versions of the same hostname. */
const mayFollow = (from: URL, to: URL) =>
  siteOf(to.hostname) === siteOf(from.hostname) &&
  (to.protocol === 'https:' || from.protocol === 'http:') &&
  !to.port &&
  !to.username &&
  !to.password &&
  to.pathname === '/' &&
  !to.search;

const CHALLENGE_PATH = /\/(sgcaptcha|cdn-cgi\/challenge)/;
/** Some of these are also on ordinary pages, so they only count on a small one. */
const CHALLENGE_PAGE =
  /_cf_chl_opt|sgcaptcha|_Incapsula_Resource|sucuri_cloudproxy|px-captcha|awsWaf/;
const SMALL_PAGE = 50_000;

export const looksLikeChallenge = (html: string) =>
  html.length < SMALL_PAGE && CHALLENGE_PAGE.test(html);

export async function readHomepage(homepage: string): Promise<Homepage> {
  let last: URL | undefined;
  try {
    const { response, finalUrl } = await fetchWithSsrfGuard(
      homepage,
      {
        headers: {
          'User-Agent': 'ZapCookingBot/1.0 (+https://zap.cooking)',
          Accept: 'text/html',
          'Cache-Control': 'no-cache'
        },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      },
      {
        // Asked before every address is opened, so nothing else is ever contacted.
        fetchImpl: (input, init) => {
          const next = new URL(String(input));
          if (last && !mayFollow(last, next)) throw new Moved(next);
          last = next;
          return fetch(input, init);
        }
      }
    );
    if (
      [401, 403, 429].includes(response.status) ||
      response.headers.get('cf-mitigated') === 'challenge' ||
      response.headers.has('x-amzn-waf-action')
    ) {
      void response.body?.cancel().catch(() => {});
      return { state: 'blocked' };
    }
    const isPage = /^(text\/html|application\/xhtml\+xml)\b/i.test(
      response.headers.get('content-type') ?? ''
    );
    // Null when it's over the limit: part of a page can't show that something isn't there.
    const html = response.ok && isPage ? await cappedText(response, MAX_BYTES) : null;
    if (html !== null) return { state: 'page', url: finalUrl, html };
    void response.body?.cancel().catch(() => {});
    return { state: 'failed' };
  } catch (error) {
    if (error instanceof Moved)
      return CHALLENGE_PATH.test(error.to.pathname)
        ? { state: 'blocked' }
        : { state: 'moved', to: `${error.to.origin}${error.to.pathname}` };
    console.warn('[kitchen blog] Could not read a homepage:', (error as Error)?.message);
    return { state: 'failed' };
  }
}

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const isElement = (node: Node, tag: string): node is Element =>
  'tagName' in node && node.tagName === tag && node.namespaceURI === html5.NS.HTML;
const attribute = (el: Element, name: string) => el.attrs.find((a) => a.name === name)?.value ?? '';

const tooMuch = () => new Error('too much to read');

/**
 * The page's elements. Throws if it's too big or too deep to read.
 *
 * Text is left out to save memory. Comments, scripts and templates have no elements in them.
 */
function readElements(html: string) {
  let depth = 0;
  let totalDepth = 0;
  let parts = 0;
  const count = () => {
    if (++parts > MAX_PARTS) throw tooMuch();
  };
  const parser = new Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap>({
    treeAdapter: {
      ...defaultTreeAdapter,
      insertText: () => {},
      insertTextBefore: () => {},
      // Not onItemPush: that isn't called for tags that never close, such as <br>.
      createElement: (tag, namespace, attrs) => {
        count();
        return defaultTreeAdapter.createElement(tag, namespace, attrs);
      },
      createCommentNode: (text) => {
        count();
        return defaultTreeAdapter.createCommentNode(text);
      },
      // The usual ones search a whole list for each element, which is slow in a long one. We
      // don't need the order. So the parser adds at the end, and we look from the end when it
      // takes something out. It moves everything in an element starting with the last one.
      getFirstChild: (parent) => parent.childNodes[parent.childNodes.length - 1] ?? null,
      insertBefore: (parent, node) => defaultTreeAdapter.appendChild(parent, node),
      detachNode: (node) => {
        const siblings = node.parentNode?.childNodes;
        if (siblings) siblings.splice(siblings.lastIndexOf(node), 1);
        node.parentNode = null;
      },
      // A second <html> or <body> adds its attributes to the first one's.
      adoptAttributes: (element, attrs) => {
        count();
        defaultTreeAdapter.adoptAttributes(element, attrs);
        if (element.attrs.length > MAX_ATTRIBUTES) throw tooMuch();
      },
      onItemPush: () => {
        if (++depth > MAX_DEPTH) throw tooMuch();
      },
      onItemPop: () => {
        depth--;
      }
    }
  });
  // Each attribute is compared with all the others of its tag, so one huge tag is slow long
  // before it's an element. The parser has no limit for it, but it can read in pieces.
  const reading = parser.tokenizer as unknown as { currentToken: { attrs?: unknown[] } | null };
  for (let at = 0; at < html.length; at += PIECE) {
    parser.tokenizer.write(html.slice(at, at + PIECE), false);
    if ((reading.currentToken?.attrs?.length ?? 0) > MAX_ATTRIBUTES) throw tooMuch();
    totalDepth += depth;
    if (totalDepth > MAX_TOTAL_DEPTH) throw tooMuch();
  }
  parser.tokenizer.write('', true);
  return parser.document;
}

/**
 * Which proof the page has, if any. A link inside a comment, script or template doesn't count. Throws if
 * the page is too big or too deep to read.
 */
export function findProof(
  html: string,
  { link, code }: { link: string | null; code: string }
): 'link' | 'code' | null {
  const document = readElements(html);
  const root = document.childNodes.find((n) => isElement(n, 'html')) as Element | undefined;
  const head = root?.childNodes.find((n) => isElement(n, 'head')) as Element | undefined;
  const hasCode = head?.childNodes.some(
    (n) =>
      isElement(n, 'meta') &&
      attribute(n, 'name') === BLOG_CODE_NAME &&
      attribute(n, 'content').trim() === code
  );
  if (hasCode) return 'code';
  if (!link) return null;

  const left: Node[] = [document];
  for (let node = left.pop(); node; node = left.pop()) {
    if (
      isElement(node, 'a') &&
      attribute(node, 'href').trim() === link &&
      attribute(node, 'rel').toLowerCase().split(/\s+/).includes('me')
    )
      return 'link';
    if ('childNodes' in node) for (const child of node.childNodes) left.push(child);
  }
  return null;
}
