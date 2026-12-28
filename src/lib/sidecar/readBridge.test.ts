import { describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';

vi.mock('$app/environment', () => ({ browser: false, dev: false, building: false }));

import {
  addRelayHintsToMentions,
  buildArticleEventTags,
  extractMentionPubkeys,
  generateArticleIdentifier,
  htmlToArticleMarkdown,
  isLegacyHtmlContent,
  normalizeArticleContent,
  sanitizeArticleSlug,
  sanitizeArticleTag,
  stripArticleUploadingPlaceholders
} from './readBridge';

describe('readBridge', () => {
  it('strips transient inline upload placeholders while keeping real markdown images', () => {
    expect(
      stripArticleUploadingPlaceholders('Intro\n\n![Uploading photo.jpg…]()\n\nOutro')
    ).toBe('Intro\n\nOutro');
    expect(stripArticleUploadingPlaceholders('![Uploading photo.jpg…]()\n\nOnly text')).toBe(
      'Only text'
    );
    expect(stripArticleUploadingPlaceholders('Only text\n\n![Uploading photo.jpg…]()')).toBe(
      'Only text'
    );
    expect(stripArticleUploadingPlaceholders('![Uploading photo.jpg…]()')).toBe('');
    const realImg = 'Intro\n\n![Fresh loaf](https://cdn.example/loaf.jpg)\n\nOutro';
    expect(stripArticleUploadingPlaceholders(realImg)).toBe(realImg);
  });

  it('detects and migrates legacy Tiptap HTML drafts including mention spans', () => {
    const npub = nip19.npubEncode('a'.repeat(64));
    const legacyHtml = `<p>Hello <span data-type="mention" data-id="${npub}">@alice</span></p><h2>Steps</h2><ul><li><strong>Boil</strong> water</li></ul>`;
    expect(isLegacyHtmlContent(legacyHtml)).toBe(true);
    const md = normalizeArticleContent(legacyHtml);
    expect(md).toContain(`nostr:${npub}`);
    expect(md).toContain('## Steps');
    expect(md).toContain('**Boil** water');

    // Native Markdown is untouched
    const nativeMd = '## Sourdough\n\nJust flour, water, salt.';
    expect(isLegacyHtmlContent(nativeMd)).toBe(false);
    expect(normalizeArticleContent(nativeMd)).toBe(nativeMd);
    expect(htmlToArticleMarkdown('')).toBe('');
  });

  it('generates and sanitizes NIP-23 d-tag identifiers and topic tags', () => {
    expect(generateArticleIdentifier('Cast Iron: Season Like a Pro!')).toBe(
      'cast-iron-season-like-a-pro'
    );
    expect(generateArticleIdentifier('', 12345)).toBe('article-12345');
    expect(sanitizeArticleSlug('  My__Custom Slug!! ')).toBe('my-custom-slug');
    expect(sanitizeArticleTag('#Sourdough_Bread!')).toBe('sourdoughbread');
  });

  it('rewrites npub mentions to nprofile with up to 2 outbox relays and extracts p tags', async () => {
    const pk = 'b'.repeat(64);
    const npub = nip19.npubEncode(pk);
    const input = `Thanks to nostr:${npub} for the starter!`;

    const hinted = await addRelayHintsToMentions(input, async () => [
      'wss://relay1.example',
      'wss://relay2.example',
      'wss://relay3.example'
    ]);
    expect(hinted).toContain('nostr:nprofile1');
    expect(hinted).not.toContain(`nostr:${npub}`);
    expect(extractMentionPubkeys(hinted)).toEqual([pk]);
    expect(extractMentionPubkeys(input)).toEqual([pk]);
  });

  it('leaves recipe tags out of an article, from old drafts too', () => {
    const tags = buildArticleEventTags({
      identifier: 'a', title: 'A', subtitle: '', coverImage: '', coverAlt: '',
      tags: ['bread', 'zapcooking', '#NostrCooking'],
      markdownContent: 'Text', nowSecs: 1_700_000_000, sensitive: false
    });
    expect(tags.filter((t) => t[0] === 't').map((t) => t[1])).toEqual(['zapreads', 'bread']);
  });

  it('builds NIP-23 kind 30023 tags with zapreads, cover imeta alt, topic limit, and mentions', () => {
    const pk = 'c'.repeat(64);
    const npub = nip19.npubEncode(pk);
    const tags = buildArticleEventTags({
      identifier: 'fermentation-notes',
      title: 'Fermentation Notes',
      subtitle: 'Salt ratios that never fail',
      coverImage: 'https://img.example/jar.jpg',
      coverAlt: 'Glass jar of fermenting cabbage',
      tags: ['zapreads', '#Fermentation', 'fermentation', 'Pickles', ...Array.from({ length: 25 }, (_, i) => `tag${i}`)],
      markdownContent: `Inspired by nostr:${npub}`,
      nowSecs: 1_700_000_000,
      sensitive: true
    });

    expect(tags).toContainEqual(['d', 'fermentation-notes']);
    expect(tags).toContainEqual(['title', 'Fermentation Notes']);
    expect(tags).toContainEqual(['summary', 'Salt ratios that never fail']);
    expect(tags).toContainEqual(['image', 'https://img.example/jar.jpg']);
    expect(tags).toContainEqual(['imeta', 'url https://img.example/jar.jpg', 'alt Glass jar of fermenting cabbage']);
    expect(tags).toContainEqual(['published_at', '1700000000']);
    expect(tags).toContainEqual(['t', 'zapreads']);
    expect(tags).toContainEqual(['t', 'fermentation']);
    expect(tags).toContainEqual(['t', 'pickles']);
    // zapreads + at most 20 unique user topics = 21 total t tags
    expect(tags.filter((t) => t[0] === 't')).toHaveLength(21);
    expect(tags).toContainEqual(['p', pk]);
    expect(tags).toContainEqual(['content-warning', '']);
  });

  it('rejects non-http(s) cover URLs in buildArticleEventTags', () => {
    const tags = buildArticleEventTags({
      identifier: 'safe-post',
      title: 'Safe Post',
      coverImage: 'javascript:alert(1)',
      coverAlt: 'ignored',
      tags: [],
      markdownContent: 'body',
      nowSecs: 1_700_000_000
    });
    expect(tags.find((t) => t[0] === 'image')).toBeUndefined();
    expect(tags.find((t) => t[0] === 'imeta')).toBeUndefined();
  });
});
