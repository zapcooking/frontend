import { describe, expect, it } from 'vitest';
import { parseLegacyNoteDraft } from './legacyNoteDraftMigration';

describe('parseLegacyNoteDraft', () => {
  it('migrates a plain legacy note draft with media and strips duplicate image URLs', () => {
    const raw = JSON.stringify({
      content: 'Fresh focaccia out of the oven!\nhttps://cdn.example/focaccia.jpg',
      media: [{ url: 'https://cdn.example/focaccia.jpg', alt: 'Golden focaccia', isVideo: false }],
      timestamp: 1700000000000
    });

    const parsed = parseLegacyNoteDraft(raw, 1700000500000);
    expect(parsed).not.toBeNull();
    expect(parsed!.updatedAt).toBe(1700000000000);
    expect(parsed!.fields.kind).toBe('note');
    expect(parsed!.fields.text).toBe('Fresh focaccia out of the oven!');
    expect(parsed!.fields.media).toEqual([
      { url: 'https://cdn.example/focaccia.jpg', isVideo: false, alt: 'Golden focaccia' }
    ]);
    expect(parsed!.fields.poll).toBeNull();
  });

  it('migrates a legacy zap poll draft as an ordinary poll', () => {
    const raw = JSON.stringify({
      content: 'What should I bake tonight?',
      zapPoll: {
        options: [
          { id: '0', label: 'Sourdough' },
          { id: '1', label: 'Brioche' }
        ],
        pollType: 'singlechoice',
        valueMinimum: 21,
        valueMaximum: 1000,
        closedAt: 1700086400
      }
    });

    const parsed = parseLegacyNoteDraft(raw, 1700000000000);
    expect(parsed).not.toBeNull();
    expect(parsed!.fields.kind).toBe('poll');
    expect(parsed!.fields.text).toBe('What should I bake tonight?');
    expect(parsed!.fields.media).toEqual([]);
    expect(parsed!.fields.poll?.options).toEqual(['Sourdough', 'Brioche']);
    expect(parsed!.fields.poll?.ends).toEqual({ kind: 'in', secs: 86400 });
    expect(parsed!.fields.poll).not.toHaveProperty('zapPoll');
  });

  it('skips temporary rescheduling copies so scheduled posts are never duplicated as drafts', () => {
    const raw = JSON.stringify({
      content: 'Scheduled dinner post',
      rescheduling: { jobId: 'job-1', publishAt: 1700050000 }
    });

    expect(parseLegacyNoteDraft(raw, 1700000000000)).toBeNull();
  });

  it('migrates older drafts with parallel images, imageAlts, videos, replacesUnsent, and savedAt', () => {
    const raw = JSON.stringify({
      content: 'Dinner prep\nhttps://cdn.example/prep.jpg\nhttps://cdn.example/sizzle.mp4',
      images: ['https://cdn.example/prep.jpg'],
      imageAlts: { 'https://cdn.example/prep.jpg': 'Chopped onions' },
      videos: ['https://cdn.example/sizzle.mp4'],
      replacesUnsent: 'unsent-42',
      savedAt: 1700001234000
    });

    const parsed = parseLegacyNoteDraft(raw, 1700009999000);
    expect(parsed).not.toBeNull();
    expect(parsed!.updatedAt).toBe(1700001234000);
    expect(parsed!.fields.kind).toBe('note');
    expect(parsed!.fields.text).toBe('Dinner prep');
    expect(parsed!.fields.media).toEqual([
      { url: 'https://cdn.example/prep.jpg', isVideo: false, alt: 'Chopped onions' },
      { url: 'https://cdn.example/sizzle.mp4', isVideo: true }
    ]);
    expect(parsed!.fields.replacesUnsent).toBe('unsent-42');
  });

  it('keeps Pantry only and Sensitive of a post opened again before a reload', () => {
    const send = { pantryOnly: true, sensitive: true };
    const parsed = parseLegacyNoteDraft(JSON.stringify({ content: 'For members', media: [], send }));
    expect(parsed!.fields.send).toEqual(send);
    expect(parseLegacyNoteDraft(JSON.stringify({ content: 'Soup' }))!.fields).not.toHaveProperty('send');
  });

  it('migrates a media-only legacy draft that uses images/videos without text', () => {
    const raw = JSON.stringify({
      content: '',
      images: ['https://cdn.example/only-photo.jpg'],
      savedAt: 1700002222000
    });

    const parsed = parseLegacyNoteDraft(raw, 1700009999000);
    expect(parsed).not.toBeNull();
    expect(parsed!.updatedAt).toBe(1700002222000);
    expect(parsed!.fields.media).toEqual([
      { url: 'https://cdn.example/only-photo.jpg', isVideo: false }
    ]);
  });

  it('returns null for empty, malformed, or whitespace-only payloads', () => {
    expect(parseLegacyNoteDraft(null)).toBeNull();
    expect(parseLegacyNoteDraft('not-json')).toBeNull();
    expect(parseLegacyNoteDraft(JSON.stringify({ content: '   ', media: [] }))).toBeNull();
  });
});
