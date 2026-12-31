// @vitest-environment jsdom
/** What the page after payment says about renewal: only Cook+ paid by card renews. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const address = vi.hoisted(() => ({ search: '' }));

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/stores', () => ({
  page: {
    subscribe(run: (value: { url: URL }) => void) {
      run({ url: new URL(`https://zap.cooking/membership/confirmation?${address.search}`) });
      return () => {};
    }
  }
}));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/nip05Service', () => ({}));
vi.mock('$lib/ownName', () => ({ lookupOwnName: async () => ({ known: false }) }));
vi.mock('$lib/stores/membershipStatus', () => ({ refreshMembership: vi.fn() }));

import Confirmation from './confirmation/+page.svelte';

const RENEWAL =
  'Cook+ renews automatically at $49 a year or $4.99 a month, matching the plan you chose, until you cancel. To cancel, go to https://zap.cooking/membership and choose "Manage or cancel membership", or email support@zap.cooking, before your renewal date. You keep access to the end of the paid period. No refunds for part periods, except where the law requires. We\'ll tell you before any price change.';

let open: { $destroy(): void };
let answer: () => Response;

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never;
  answer = () => Response.json({ success: true });
  vi.stubGlobal('fetch', async () => answer());
});
afterEach(() => {
  open.$destroy();
  vi.unstubAllGlobals();
});

async function show(search: string, heading: string) {
  address.search = search;
  open = new Confirmation({ target: document.body });
  await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toContain(heading));
  return document.body.textContent!.replace(/\s+/g, ' ');
}

describe('renewal text after payment', () => {
  it('shows after a Cook+ card payment, with links to cancel', async () => {
    expect(await show('tier=cook&payment_method=stripe&session_id=cs_1', 'Welcome to')).toContain(
      RENEWAL
    );
    const links = [...document.querySelectorAll('.renewal-text a')].map((a) =>
      a.getAttribute('href')
    );
    expect(links).toEqual(['/membership', 'mailto:support@zap.cooking']);
  });

  it('stays away after a Lightning payment', async () => {
    expect(await show('tier=cook&payment_method=lightning', 'Welcome to')).not.toContain(
      'renews automatically'
    );
  });

  it('stays away for Founders, by card too', async () => {
    expect(
      await show('tier=genesis&payment_method=stripe&session_id=cs_1', 'Welcome to')
    ).not.toContain('renews automatically');
  });

  it("stays away when the membership couldn't be set up", async () => {
    answer = () => Response.json({ error: 'no' }, { status: 500 });
    expect(
      await show('tier=cook&payment_method=stripe&session_id=cs_1', "We couldn't finish")
    ).not.toContain('renews automatically');
  });
});
