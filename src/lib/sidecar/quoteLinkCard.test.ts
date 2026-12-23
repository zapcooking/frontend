// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';

// The page a quoted note links to is drawn as a card under the note.

(window as unknown as Record<string, unknown>).SidecarI18n = {
  t: (k: string, v?: Record<string, unknown>) => k.replace(/\{\{(\w+)\}\}/g, (_, n) => String(v?.[n])),
  tn: (k: string) => k,
  fill: (s: string) => [s],
  fmtDate: () => '1970'
};
await import('./sidecar-globals');
await import('../vendor/sidecar/composer-core.js');

type Composer = {
  buildQuoteBlock(ref: string, ctl: object): HTMLElement;
  renderQuotedText?(el: HTMLElement, text: string, cap: number): void;
  renderNotePreview(el: HTMLElement, text: string): void;
};
const core = (window as unknown as { SidecarCore: { installComposer(deps: object): Composer } }).SidecarCore;

const LINK = 'https://zap.cooking/recipe/naddr1chilaquiles';
const META = { title: 'Quick Chilaquiles', description: 'With eggs', image: 'https://cdn.example/c.jpg', site: 'Zap Cooking' };
let meta: (url: string) => Promise<unknown>;
const asked: string[] = [];
let n = 0;

function setup(content: string) {
  const id = (++n).toString(16).padStart(64, '0');
  const note = { id, kind: 1, pubkey: 'ab'.repeat(32), content, tags: [], created_at: 1 };
  const composer = core.installComposer({
    NT: { nip19 },
    applyAvatar: () => {},
    shortNpub: (s: string) => s,
    cachedProfile: () => null,
    fetchPreviewProfile: async () => null,
    relayUrls: async () => ['wss://relay.example'],
    poolGet: async () => note,
    poolQuerySync: async () => [note],
    call: (msg: { url: string }) => {
      asked.push(msg.url);
      return meta(msg.url);
    }
  });
  return { composer, ref: `nostr:${nip19.noteEncode(id)}` };
}
function quote(content: string) {
  const { composer, ref } = setup(content);
  const block = composer.buildQuoteBlock(ref, {});
  document.body.replaceChildren(block);
  return block;
}
const settle = () => new Promise((r) => setTimeout(r, 60));
const text = (block: HTMLElement) => block.querySelector('.reply-target-body')!.textContent;

describe('the link in a quoted note', () => {
  beforeEach(() => {
    asked.length = 0;
    meta = async () => META;
  });

  it('is a card in place of the link that ends the note', async () => {
    const block = quote(`For Christmas morning.\n${LINK}?a`);
    await vi.waitFor(() => expect(block.querySelector('.link-card')).not.toBeNull());
    const card = block.querySelector<HTMLAnchorElement>('.link-card')!;
    expect(card.href).toBe(`${LINK}?a`);
    expect(card.textContent).toContain('Quick Chilaquiles');
    expect(card.querySelector('img')!.src).toBe(META.image);
    expect(text(block)).toBe('For Christmas morning.');
    // Outside the text, which is clipped and fades.
    expect(card.closest('.reply-target-body')).toBeNull();
    await settle();
    expect(block.querySelector('.show-toggle')).toBeNull();
  });

  it('stays in the middle of a sentence, and is asked for without its comma', async () => {
    const block = quote(`I read ${LINK}?b, and liked it`);
    await vi.waitFor(() => expect(block.querySelector('.link-card')).not.toBeNull());
    expect(asked).toEqual([`${LINK}?b`]);
    expect(text(block)).toBe(`I read ${LINK}?b, and liked it`);
  });

  it('is asked for without the bracket around it, which stays in the text', async () => {
    const block = quote(`Good (see ${LINK}?h).`);
    await vi.waitFor(() => expect(block.querySelector('.link-card')).not.toBeNull());
    expect(asked).toEqual([`${LINK}?h`]);
    expect(text(block)).toBe(`Good (see ${LINK}?h).`);
    asked.length = 0;
    quote('On https://en.wikipedia.org/wiki/Mole_(sauce)');
    await vi.waitFor(() => expect(asked).toEqual(['https://en.wikipedia.org/wiki/Mole_(sauce)']));
  });

  it('stays a link when nothing is known about the page', async () => {
    meta = async () => {
      throw new Error('offline');
    };
    const block = quote(`Look ${LINK}?c`);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await settle();
    expect(block.querySelector('.link-card')).toBeNull();
    expect(text(block)).toBe(`Look ${LINK}?c`);
  });

  it('is not asked for when it is a picture or in code', async () => {
    quote('See https://cdn.example/a.jpg and `https://example.com/api`');
    await settle();
    expect(asked).toEqual([]);
  });

  it('gets its card when the block is redrawn while the page is loading', async () => {
    let answer = (_: unknown) => {};
    meta = () => new Promise((done) => (answer = done));
    const { composer, ref } = setup(`Look ${LINK}?d`);
    document.body.replaceChildren(composer.buildQuoteBlock(ref, {}));
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const again = composer.buildQuoteBlock(ref, {});
    document.body.replaceChildren(again);
    await settle();
    answer(META);
    await vi.waitFor(() => expect(again.querySelectorAll('.link-card')).toHaveLength(1));
    expect(asked).toHaveLength(1);
  });

  it('still offers the rest of a long note', async () => {
    const block = quote(`${'word '.repeat(80)}${LINK}?e`);
    await vi.waitFor(() => expect(block.querySelector('.link-card')).not.toBeNull());
    await settle();
    const toggle = block.querySelector<HTMLButtonElement>('.show-toggle')!;
    expect(toggle.textContent).toBe('Show more');
    toggle.click();
    expect(text(block)!.trim()).toBe('word '.repeat(80).trim());
    expect(block.querySelectorAll('.link-card')).toHaveLength(1);
  });

  it('offers no more when only a mention makes the note long', async () => {
    const block = quote(`For nostr:${nip19.npubEncode('cd'.repeat(32))} ${'word '.repeat(40)}${LINK}?g`);
    await vi.waitFor(() => expect(block.querySelector('.link-card')).not.toBeNull());
    await settle();
    expect(block.querySelector('.show-toggle')).toBeNull();
  });

  it('is a card in the Preview of the post too', async () => {
    const { composer, ref } = setup(`Look ${LINK}?f`);
    const pane = document.createElement('div');
    document.body.replaceChildren(pane);
    composer.renderNotePreview(pane, `Mine\n${ref}`);
    await vi.waitFor(() => expect(pane.querySelector('.note-embed .link-card')).not.toBeNull());
    expect(pane.querySelector('.embed-body')!.textContent).toBe('Look');
  });
});
