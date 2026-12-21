import { describe, expect, it, vi } from 'vitest';
import {
  chooseDmRelays,
  CLOSING_INBOX_LAST_SEND,
  CLOSING_INBOX_RELAY,
  FALLBACK_DM_RELAYS
} from './dmRelays';

const BEFORE = CLOSING_INBOX_LAST_SEND - 1;
const AFTER = CLOSING_INBOX_LAST_SEND;
const READ = ['wss://read.example', 'wss://nos.lol'];
const read = async () => READ;
const none = async () => [];

describe('someone with a working inbox', () => {
  it('gets messages there and nowhere else, and their read relays are never looked up', async () => {
    const lookup = vi.fn(read);
    expect(await chooseDmRelays(['wss://inbox.example'], lookup, BEFORE)).toEqual([
      'wss://inbox.example'
    ]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('that also lists the closing relay: only the working one is used', async () => {
    const lookup = vi.fn(read);
    const inbox = [CLOSING_INBOX_RELAY, 'wss://inbox.example'];
    expect(await chooseDmRelays(inbox, lookup, BEFORE)).toEqual(['wss://inbox.example']);
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('someone whose only inbox is auth.nostr1.com', () => {
  it('gets messages on their read relays, and on the closing relay until it shuts down', async () => {
    expect(await chooseDmRelays([CLOSING_INBOX_RELAY], read, BEFORE)).toEqual([
      ...READ,
      CLOSING_INBOX_RELAY
    ]);
    expect(await chooseDmRelays([CLOSING_INBOX_RELAY], read, AFTER)).toEqual(READ);
  });

  it('with no read relays either: gets them on the fallback relays', async () => {
    expect(await chooseDmRelays([CLOSING_INBOX_RELAY], none, AFTER)).toEqual(FALLBACK_DM_RELAYS);
    // Adding the closing relay must not change the shared list.
    await chooseDmRelays([CLOSING_INBOX_RELAY], none, BEFORE);
    expect(FALLBACK_DM_RELAYS).not.toContain(CLOSING_INBOX_RELAY);
  });

  for (const url of [
    'wss://auth.nostr1.com/',
    'WSS://Auth.Nostr1.com',
    'wss://auth.nostr1.com:443',
    ' wss://auth.nostr1.com '
  ]) {
    it(`is recognized when written as "${url}"`, async () => {
      expect(await chooseDmRelays([url], read, AFTER)).toEqual(READ);
    });
  }

  it('a different nostr1.com relay is not mistaken for it', async () => {
    expect(await chooseDmRelays(['wss://chef.nostr1.com'], read, AFTER)).toEqual([
      'wss://chef.nostr1.com'
    ]);
  });
});

describe('relay.nostr.net, which accepts messages nobody can read back', () => {
  const NET = 'wss://relay.nostr.net';

  it('is left out of the read relays that replace auth.nostr1.com', async () => {
    const both = async () => ['wss://relay.nostr.net/', 'wss://nos.lol'];
    expect(await chooseDmRelays([CLOSING_INBOX_RELAY], both, AFTER)).toEqual(['wss://nos.lol']);
    const only = async () => [NET];
    expect(await chooseDmRelays([CLOSING_INBOX_RELAY], only, AFTER)).toEqual(FALLBACK_DM_RELAYS);
  });

  it('listed next to auth.nostr1.com: messages go only there', async () => {
    const lookup = vi.fn(read);
    for (const now of [BEFORE, AFTER]) {
      expect(await chooseDmRelays([CLOSING_INBOX_RELAY, NET], lookup, now)).toEqual([NET]);
    }
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('someone who does not list auth.nostr1.com: nothing changes', () => {
  it('only inbox is relay.nostr.net: messages still go there, and no read relays are added', async () => {
    const lookup = vi.fn(read);
    expect(await chooseDmRelays(['wss://relay.nostr.net'], lookup, BEFORE)).toEqual([
      'wss://relay.nostr.net'
    ]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('no inbox list: their read relays as published, even if relay.nostr.net is the only one', async () => {
    for (const relays of [['wss://relay.nostr.net'], [CLOSING_INBOX_RELAY], READ]) {
      expect(await chooseDmRelays([], async () => relays, AFTER)).toEqual(relays);
    }
  });

  it('no inbox list and no read relays: the fallback relays', async () => {
    expect(await chooseDmRelays([], none, BEFORE)).toEqual(FALLBACK_DM_RELAYS);
  });
});
