/** Handling reports on the review page: only an admin, recorded as the one who signed. */
import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ ok: true, pubkey: 'c'.repeat(64) }));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: vi.fn(async () => auth) }));

import { recordReadsReview } from '$lib/reads/moderation.server';
import type { ReportQueue } from '$lib/reads/reportQueue';
import { GET, POST } from './+server';

const URL_ = 'http://localhost/api/admin/reads-moderation';
const event = (request: Request, env = {}) => ({ request, platform: { env } }) as never;
const load = async (env = {}): Promise<{ queue: ReportQueue | null }> =>
  (await GET(event(new Request(URL_), env))).json();
const act = (body: object) =>
  POST(event(new Request(URL_, { method: 'POST', body: JSON.stringify(body) })));

beforeEach(() => {
  auth.ok = true;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

it('handles and reopens a report as the admin who signed', async () => {
  const about = { kind: 'report', eventId: '1'.repeat(64), pubkey: 'a'.repeat(64) } as const;
  await recordReadsReview(null, { ...about, reason: 'illegal' }, '');
  const [item] = (await load()).queue!.open;

  auth.ok = false;
  expect((await act({ action: 'handle-report', id: item.id, upTo: item.last })).status).toBe(403);
  expect((await act({ action: 'reopen-report', id: item.id })).status).toBe(403);
  auth.ok = true;

  const by = 'f'.repeat(64);
  const res = await act({ action: 'handle-report', id: item.id, upTo: item.last, by });
  expect((await res.json()).handled.by).toBe(auth.pubkey);
  expect((await load()).queue).toMatchObject({
    open: [],
    handled: [{ id: item.id, handled: { by: auth.pubkey } }]
  });

  expect((await act({ action: 'reopen-report', id: item.id })).status).toBe(200);
  expect((await load()).queue).toMatchObject({ open: [{ id: item.id }], handled: [] });
  expect((await act({ action: 'handle-report', id: 'x', upTo: item.last })).status).toBe(400);
  expect((await act({ action: 'reopen-report', id: 'x' })).status).toBe(400);
});

it("says so when the reports can't be read, and still gives the lists", async () => {
  const list = async () => {
    throw new Error('KV is down');
  };
  const page = await load({ GATED_CONTENT: { get: async () => null, list } });
  expect(page.queue).toBeNull();
  expect(page).toHaveProperty('lists.blockedPubkeys');
});

it('the page has nothing that could load or link to a reported post', () => {
  const source = readFileSync('src/routes/admin/reads-moderation/ReportList.svelte', 'utf8');
  const markup = source.slice(source.indexOf('</script>'), source.indexOf('<style>'));
  expect(markup).toContain('item.eventId');
  expect(markup).not.toMatch(/@html|<(?!li|ul|p|div|span|strong|details|summary|button|\/)\w+/);
});
