// @vitest-environment jsdom

/** Hiding and undoing on the review page: nothing is hidden until the question is answered. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { nip19 } from 'nostr-tools';
import { ADMIN_PUBKEY, BACKUP_ADMIN_PUBKEY } from '$lib/adminAuth';
import type { HiddenItem } from '$lib/hiddenList';
import HideEverywhere from './HideEverywhere.svelte';

const BAD = 'b'.repeat(64);
const POST_ID = '1'.repeat(64);

let stored: HiddenItem[];
let failing: boolean;
const changes: Record<string, string>[] = [];
const signedFetch = vi.fn(async (method: string, _path: string, body?: string) => {
  if (failing) return new Response('{}', { status: 500 });
  if (method === 'GET') return new Response(JSON.stringify({ items: stored }));
  const change = JSON.parse(body!);
  changes.push(change);
  const { action, type, value } = change;
  const item: HiddenItem = { type, value, by: ADMIN_PUBKEY, at: '2026-12-24T15:00:00.000Z' };
  if (action === 'undo') item.undone = { by: BACKUP_ADMIN_PUBKEY, at: '2026-12-24T16:00:00.000Z' };
  return new Response(JSON.stringify({ item }));
});

let section: HideEverywhere;
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const says = (words: string) => vi.waitFor(() => expect(text()).toContain(words));
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);
function paste(value: string) {
  const input = document.querySelector('input')!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

beforeEach(async () => {
  stored = [];
  failing = false;
  changes.length = 0;
  section = new HideEverywhere({ target: document.body, props: { signedFetch } });
  await says('Hidden now (0)');
});
afterEach(() => section.$destroy());

it('asks first, hides, and undoes', async () => {
  paste(nip19.npubEncode(BAD));
  await vi.waitFor(() => expect(button('Continue')!.disabled).toBe(false));
  button('Continue')!.click();
  await says('Hide this account from everyone?');
  expect(changes).toEqual([]);

  button('Hide account')!.click();
  await says('Account hidden.');
  await says('Hidden now (1)');
  await says('Hidden by the main admin');
  expect(changes).toEqual([{ action: 'hide', type: 'account', value: BAD }]);

  button('Undo')!.click();
  await says('Account is back.');
  await says('Hidden now (0)');
  await says('Undone by the backup admin');
  expect(changes[1]).toEqual({ action: 'undo', type: 'account', value: BAD });
});

it('hides nothing on Cancel', async () => {
  await section.ask(POST_ID, 'post');
  await says('Hide this post from everyone?');
  button('Cancel')!.click();
  await vi.waitFor(() => expect(text()).not.toContain('from everyone?'));
  expect(changes).toEqual([]);
});

it('says what is wrong with what was pasted', async () => {
  const cases: [string, string][] = [
    [POST_ID, 'That could be a post or an account.'],
    ['soup', 'That isn’t a link or an ID we can read.'],
    [nip19.npubEncode(ADMIN_PUBKEY), 'That’s an admin’s account'],
    [nip19.neventEncode({ id: POST_ID, kind: 30023 }), 'gets a new ID when it’s edited']
  ];
  for (const [pasted, answer] of cases) {
    await section.ask(pasted);
    await says(answer);
    expect(text()).not.toContain('from everyone?');
  }
});

it('says so when a change was not saved, and keeps the question', async () => {
  await section.ask(BAD, 'account');
  await says('from everyone?');
  failing = true;
  button('Hide account')!.click();
  await says('nothing was hidden');
  expect(button('Hide account')).toBeDefined();
  expect(text()).toContain('Hidden now (0)');
});

it('has nothing that could load or link to what is hidden', () => {
  const source = readFileSync('src/routes/admin/reads-moderation/HideEverywhere.svelte', 'utf8');
  const markup = source.slice(source.indexOf('</script>'), source.indexOf('<style>'));
  expect(markup).not.toMatch(/@html|<(?:a|img|video|iframe|svelte:component|[A-Z])\b/);
});
