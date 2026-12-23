/** Text from a blog's structured data, which may have web codes, HTML or both in it. */
import { defaultTreeAdapter, parseFragment, type DefaultTreeAdapterTypes } from 'parse5';

/** Tags that start a new line on a page. */
const NEW_LINE = new Set(
  'address article aside blockquote br dd div dl dt figcaption figure h1 h2 h3 h4 h5 h6 hr li ol p pre section table tr ul'.split(
    ' '
  )
);
const NOT_TEXT = new Set(['script', 'style', 'template', 'noscript']);
/** A web code that's still there after one pass: some blogs write &amp;frac12; for ½. */
const WEB_CODE = /&(#\d+|#x[\da-f]+|[a-z]+\d*);/i;

const KNOWN_TAGS =
  'a abbr address article aside b big blockquote br button center cite code dd del div dl dt em figcaption figure font footer h[1-6] header hr i iframe img input ins label li link mark meta noscript o:p ol p path picture pre q s script section small source span strike strong style sub sup svg table tbody td template tfoot th thead time title tr u ul video wbr'.replaceAll(
    ' ',
    '|'
  );
const TAG = new RegExp(`</?(${KNOWN_TAGS})(\\s[^<>]*)?/?>`, 'i');
/** What a browser takes for a tag, and hides, but isn't one: "Cook to <b160F, then rest". */
const NOT_A_TAG = new RegExp(`</?(?!(${KNOWN_TAGS})(\\s[^<>]*)?/?>)[a-z]`, 'i');

function oncePlain(html: string): string {
  let out = '';
  const left: (DefaultTreeAdapterTypes.Node | string)[] = [parseFragment(html)];
  for (let node = left.pop(); node !== undefined; node = left.pop()) {
    if (typeof node === 'string') out += node;
    else if (defaultTreeAdapter.isTextNode(node)) out += node.value;
    else if ('childNodes' in node) {
      const tag = 'tagName' in node ? node.tagName : '';
      if (NOT_TEXT.has(tag)) continue;
      const breaks = NEW_LINE.has(tag);
      if (breaks) left.push('\n');
      for (let i = node.childNodes.length - 1; i >= 0; i--) left.push(node.childNodes[i]);
      if (breaks) left.push('\n');
    }
  }
  return out;
}

/** The text without HTML, and whether something in it may have been taken for HTML. */
function plain(value: unknown): { text: string; hidden: boolean } {
  if (typeof value !== 'string' && typeof value !== 'number') return { text: '', hidden: false };
  const given = String(value);
  const text = oncePlain(given);
  const hidden = NOT_A_TAG.test(given);
  // Some blogs write the HTML itself in web codes too.
  if (!WEB_CODE.test(text) && !TAG.test(text)) return { text, hidden };
  return { text: oncePlain(text), hidden: hidden || NOT_A_TAG.test(text) };
}

/** Some of these words may be missing from linesOf(). */
export const mayHideWords = (value: unknown): boolean => plain(value).hidden;

/** The lines someone would see on a page: no HTML, web codes as characters, no empty lines. */
export function linesOf(value: unknown): string[] {
  return plain(value)
    .text.split(/[\n\r\u2028\u2029]+/)
    .map((line) =>
      line
        .replace(/[\u200b\u2060\ufeff]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);
}

export const lineOf = (value: unknown): string => linesOf(value).join(' ');
