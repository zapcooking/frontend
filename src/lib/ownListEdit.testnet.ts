import type { Filter, finalizeEvent } from 'nostr-tools';

/**
 * The state of the fake relays, on its own: mocks of `$lib/nostr` load this
 * file, and whatever such a file imports would bypass the mocks.
 */

export type Signed = ReturnType<typeof finalizeEvent>;
export interface FakeRelay {
  /** What it answers with, after `delay` ms. */
  events?: Signed[];
  delay?: number;
  /** Connects and never answers. */
  silent?: boolean;
  /** Doesn't check what it was asked for. */
  careless?: boolean;
}

export const OWN = 'wss://own.example';
export const APP = ['wss://app-one.example', 'wss://app-two.example'];

export const net = {
  relays: {} as Record<string, FakeRelay>,
  /** The member's write relays; null: not known. */
  ownWrite: [OWN] as string[] | null,
  /** Filters asked, per relay. */
  asked: [] as { url: string; filter: Filter }[],
  /** What publish does. */
  publish: 'ok' as 'ok' | 'stored-no-ok' | 'lost',
  published: [] as { event: Signed; relays: string[] }[],
  duringRead: null as null | (() => void)
};
