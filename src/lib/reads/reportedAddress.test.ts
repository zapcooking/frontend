/** A report's address is only trusted when the post itself proves it. */
import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { checkReportedAddress, eventForReport } from './reportedAddress';

const secret = generateSecretKey();
const pubkey = getPublicKey(secret);
const make = (kind: number, tags: string[][]) =>
  finalizeEvent({ kind, created_at: 1_700_000_000, content: 'Stir.', tags }, secret);
const address = (identifier: string, by = pubkey, kind = 30023) =>
  nip19.naddrEncode({ kind, pubkey: by, identifier });
const recipe = make(30023, [['d', 'pie']]);
const event = eventForReport(recipe);
const report = { eventId: recipe.id, pubkey, naddr: address('pie'), event };

describe('with the post', () => {
  it('knows the address is right', () => {
    expect(checkReportedAddress(report)).toEqual({ naddr: address('pie'), addressChecked: true });
  });

  it('uses the real address when the report has another one, or none', () => {
    for (const naddr of [address('cake'), address('pie', 'b'.repeat(64)), '']) {
      expect(checkReportedAddress({ ...report, naddr })).toEqual({
        naddr: address('pie'),
        addressChecked: true
      });
    }
  });

  it("leaves the address out for a post that has none, or whose name doesn't fit in one", () => {
    for (const post of [make(1, []), make(30023, [['d', 'a'.repeat(300)]])]) {
      const { id, kind, created_at, tags, content } = post;
      const sent = { kind, created_at, tags, content };
      expect(checkReportedAddress({ ...report, eventId: id, event: sent })).toEqual({
        naddr: '',
        addressChecked: false
      });
    }
  });
});

describe('without proof', () => {
  const unproven: unknown[] = [
    undefined,
    null,
    'soup',
    7,
    [],
    {},
    { ...event, content: 'changed' },
    { ...event, tags: [['d', 'cake']] },
    { ...event, tags: 'pie' },
    { ...event, tags: [[{}]] }
  ];

  it("keeps the author's address, and says it isn't known", () => {
    for (const sent of unproven) {
      expect(checkReportedAddress({ ...report, event: sent })).toEqual({
        naddr: address('pie'),
        addressChecked: false
      });
    }
  });

  it("leaves out another author's address", () => {
    for (const sent of unproven) {
      const naddr = address('', 'b'.repeat(64));
      expect(checkReportedAddress({ ...report, naddr, event: sent })).toEqual({
        naddr: '',
        addressChecked: false
      });
    }
  });

  it('keeps an address that is all the report has', () => {
    const naddr = address('pie', 'b'.repeat(64));
    expect(checkReportedAddress({ ...report, eventId: '', naddr })).toEqual({
      naddr,
      addressChecked: false
    });
  });
});

it('the sender includes only a post with an address, and not a huge one', () => {
  expect(event).toEqual({
    kind: 30023,
    created_at: recipe.created_at,
    tags: recipe.tags,
    content: 'Stir.'
  });
  expect(eventForReport(make(1, []))).toBeUndefined();
  expect(eventForReport({ kind: 30023, tags: [['d', 'pie']] })).toBeUndefined();
  expect(eventForReport({ ...recipe, content: 'a'.repeat(100_001) })).toBeUndefined();
});
