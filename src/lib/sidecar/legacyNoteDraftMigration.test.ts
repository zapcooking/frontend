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

  it('migrates a legacy poll draft including zap poll settings', () => {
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
    expect(parsed!.fields.poll?.zapPoll).toEqual({ enabled: true, minSats: 21, maxSats: 1000 });
  });

  it('skips temporary rescheduling copies so scheduled posts are never duplicated as drafts', () => {
    const raw = JSON.stringify({
      content: 'Scheduled dinner post',
      rescheduling: { jobId: 'job-1', publishAt: 1700050000 }
    });

    expect(parseLegacyNoteDraft(raw, 1700000000000)).toBeNull();
  });

  it('returns null for empty, malformed, or whitespace-only payloads', () => {
    expect(parseLegacyNoteDraft(null)).toBeNull();
    expect(parseLegacyNoteDraft('not-json')).toBeNull();
    expect(parseLegacyNoteDraft(JSON.stringify({ content: '   ', media: [] }))).toBeNull();
  });
});
