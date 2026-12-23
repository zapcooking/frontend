import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools';
import { signAs } from './signAs';

const mine = generateSecretKey();
const me = getPublicKey(mine);
const template = { kind: 1, created_at: 1_800_000_000, tags: [['t', 'foodstr']], content: 'Soup' };
/** Writes its own pubkey into what it's given, as finalizeEvent does. */
const signer = (key: Uint8Array) =>
  ({ sign: async (event: typeof template) => finalizeEvent(event, key).sig }) as never;

describe('signAs', () => {
  it('signs what it was given, as this account', async () => {
    const event = await signAs(me, signer(mine), template);
    expect(event).toMatchObject({ ...template, pubkey: me });
    expect(verifyEvent({ ...event })).toBe(true);
  });

  it('refuses another account, even if the signer rewrites the event', async () => {
    await expect(signAs(me, signer(generateSecretKey()), template)).rejects.toThrow(
      'another account'
    );
  });

  it("isn't affected by a signer changing the tags", async () => {
    const changes = {
      sign: async (event: typeof template) => {
        event.tags[0][1] = 'nsfw';
        return finalizeEvent(event, mine).sig;
      }
    } as never;
    await expect(signAs(me, changes, template)).rejects.toThrow('changed');
    expect(template.tags).toEqual([['t', 'foodstr']]);
  });

  it('refuses when nobody is signed in', async () => {
    await expect(signAs(me, undefined, template)).rejects.toThrow('not signed in');
  });
});
