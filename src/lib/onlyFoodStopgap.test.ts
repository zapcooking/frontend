import { describe, it, expect } from 'vitest';
import { nip19 } from 'nostr-tools';
import { ONLYFOOD_BLOCKED_PUBKEYS, passesOnlyFoodStopgap } from './onlyFoodStopgap';

const BLOCKED_NPUB = 'npub1r069yjws95tycya0pc805vcg69t74up6tdlmawr08f8t8m26zmnsmz0gaw';
const BLOCKED_HEX = nip19.decode(BLOCKED_NPUB).data as string;

const SPAM_ACCOUNTS = [
  '3c0102537468870c595b65aac0e15869d18e268c055ad044c0aa40db5222b903',
  '22cdf49c0c0b39ab4d7eafb500e1ca69efa7a0c91edf418d9a848b6f18997a67',
  'e859f7912433cf3d3551e07dc31f9c964d4b464e3ff1449ddf0c2fbf8abc8d7f'
];
const NORMAL = 'a'.repeat(64);

describe('OnlyFood stopgap denylist', () => {
  it('stores the hex that the commented npub decodes to', () => {
    expect(ONLYFOOD_BLOCKED_PUBKEYS.has(BLOCKED_HEX)).toBe(true);
  });

  it('excludes an event from the blocked pubkey', () => {
    expect(passesOnlyFoodStopgap({ pubkey: BLOCKED_HEX })).toBe(false);
    expect(passesOnlyFoodStopgap({ pubkey: BLOCKED_HEX.toUpperCase() })).toBe(false);
  });

  it('passes an event from a normal pubkey', () => {
    expect(passesOnlyFoodStopgap({ pubkey: 'a'.repeat(64) })).toBe(true);
    expect(passesOnlyFoodStopgap({})).toBe(true);
  });

  it('blocks the three spam accounts and nobody else new', () => {
    for (const pubkey of SPAM_ACCOUNTS) {
      expect(passesOnlyFoodStopgap({ pubkey })).toBe(false);
      expect(passesOnlyFoodStopgap({ pubkey: pubkey.toUpperCase() })).toBe(false);
    }
    expect([...ONLYFOOD_BLOCKED_PUBKEYS].sort()).toEqual([BLOCKED_HEX, ...SPAM_ACCOUNTS].sort());
  });

  it('blocks a repost of a blocked account by someone else', () => {
    for (const pubkey of SPAM_ACCOUNTS) {
      expect(passesOnlyFoodStopgap({ pubkey: NORMAL }, { pubkey })).toBe(false);
      expect(passesOnlyFoodStopgap({ pubkey }, { pubkey: NORMAL })).toBe(false);
    }
  });

  it('passes a repost between normal accounts, or one that carries no note', () => {
    expect(passesOnlyFoodStopgap({ pubkey: NORMAL }, { pubkey: 'b'.repeat(64) })).toBe(true);
    expect(passesOnlyFoodStopgap({ pubkey: NORMAL }, null)).toBe(true);
  });
});
