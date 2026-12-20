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

/** The lines someone would see on a page: no HTML, web codes as characters, no empty lines. */
export function linesOf(value: unknown): string[] {
  if (typeof value !== 'string' && typeof value !== 'number') return [];
  let text = oncePlain(String(value));
  if (WEB_CODE.test(text)) text = oncePlain(text);
  return text
    .split(/[\n\r\u2028\u2029]+/)
    .map((line) =>
      line
        .replace(/[\u200b\u2060\ufeff]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);
}

export const lineOf = (value: unknown): string => linesOf(value).join(' ');
