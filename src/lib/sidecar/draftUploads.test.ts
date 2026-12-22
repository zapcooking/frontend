// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';

vi.mock('$lib/draftStore', () => ({}));
vi.mock('../../components/reads/articleDraftStore', () => ({}));
vi.mock('$lib/draftOwner', () => ({}));
vi.mock('$lib/relayListCache', () => ({}));
vi.mock('$lib/feed/imeta', () => ({}));
vi.mock('./recipeBridge', () => ({}));
const search = vi.hoisted(() => vi.fn());
vi.mock('$lib/profileSearchService', () => ({ searchProfiles: search }));

import { setTextKeepingCaret } from './draftUploads';
import { attachTextareaMentions, mentionQueryAt } from './textareaMentions';
import {
  htmlToArticleMarkdown,
  looksLikeMarkdown,
  normalizeArticleContent,
  stripArticleUploadingPlaceholders
} from './readBridge';

describe('changing the text under the caret', () => {
  const box = (text: string, caret: number) => {
    const el = document.createElement('textarea');
    el.value = text;
    el.setSelectionRange(caret, caret);
    return el;
  };
  it('moves it with the words after the change', () => {
    const el = box('one [x] two', 9);
    setTextKeepingCaret(el, 'one [longer] two');
    expect(el.value.slice(el.selectionStart)).toBe('wo');
  });
  it('leaves it before the change', () => {
    const el = box('one [x] two', 2);
    setTextKeepingCaret(el, 'one [longer] two');
    expect(el.selectionStart).toBe(2);
  });
});

describe('article text', () => {
  it('keeps the placeholder of an upload still going, and drops a dead one', () => {
    const live = '![Uploading a.jpg…]()';
    const body = `One\n\n${live}\n\nTwo\n\n![Uploading b.jpg…]()\n\nThree`;
    expect(stripArticleUploadingPlaceholders(body, new Set([live]))).toBe(`One\n\n${live}\n\nTwo\n\nThree`);
  });
  it('leaves a draft marked as Markdown alone, whatever it starts with', () => {
    const md = '<img src="https://x.example/a.png">\n\n## Heading\n\n- one\n- two';
    expect(normalizeArticleContent(md, 'markdown')).toBe(md);
    expect(normalizeArticleContent('<p>Old <strong>draft</strong></p>')).toBe('Old **draft**');
  });
  it('keeps strikethrough and drops styles', () => {
    expect(htmlToArticleMarkdown('<style>p{color:red}</style><p>was <s>5</s> 4</p>')).toBe('was ~~5~~ 4');
  });
  it('knows Markdown from rich text', () => {
    expect(looksLikeMarkdown('## Title\n\ntext')).toBe(true);
    expect(looksLikeMarkdown('see [this](https://x.example)')).toBe(true);
    expect(looksLikeMarkdown('Title\n1. first\n- second #tag')).toBe(false);
  });
});

describe('mentions in a text box', () => {
  it('finds the name being typed', () => {
    expect(mentionQueryAt('hi @jac', 7)).toEqual({ query: 'jac', at: 3 });
    expect(mentionQueryAt('me@example', 10)).toBeNull();
    expect(mentionQueryAt('hi @jac there', 13)).toBeNull();
  });
  it('writes the person picked as a nostr: link', async () => {
    const npub = nip19.npubEncode('a'.repeat(64));
    search.mockResolvedValue([{ pubkey: 'a'.repeat(64), npub, name: 'jack' }]);
    const wrap = document.createElement('div');
    const area = document.createElement('textarea');
    wrap.append(area);
    document.body.append(wrap);
    const inserted = vi.fn();
    attachTextareaMentions(area, wrap, inserted);
    area.value = 'hi @jac';
    area.setSelectionRange(7, 7);
    area.dispatchEvent(new Event('input'));
    await vi.waitFor(() => expect(wrap.querySelectorAll('li')).toHaveLength(1));
    const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    area.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(area.value).toBe(`hi nostr:${npub} `);
    expect(inserted).toHaveBeenCalledOnce();
    expect(wrap.querySelector('ul')!.hidden).toBe(true);
  });
});
