// @vitest-environment jsdom

/** The article report window: which reasons it offers, and what it sends for the urgent ones. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/toast', () => ({ showToast: vi.fn() }));
vi.mock('$lib/reads/moderationClient', () => ({ submitReadsReport: vi.fn() }));

import { submitReadsReport } from '$lib/reads/moderationClient';
import ReportArticleModal from './ReportArticleModal.svelte';

const article = { eventId: '1'.repeat(64), pubkey: 'a'.repeat(64), naddr: 'naddr1some-title' };
const event = { kind: 30023, created_at: 1, tags: [['d', 'some-title']], content: 'Stir.' };
let dialog: ReportArticleModal;
const radios = () => [...document.querySelectorAll<HTMLInputElement>('input[type=radio]')];
const said = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const submit = () =>
  [...document.querySelectorAll('button')].find((b) => /Submit/.test(b.textContent!))!.click();
async function pick(reason: string) {
  radios()
    .find((r) => r.value === reason)!
    .click();
  await Promise.resolve();
}

beforeEach(async () => {
  vi.mocked(submitReadsReport).mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  // jsdom's frame times run behind performance.now() by however long it took to start, so
  // on a busy machine a dialog would take over a second to close.
  vi.stubGlobal('requestAnimationFrame', (run: (now: number) => void) =>
    setTimeout(() => run(performance.now()), 0)
  );
  dialog = new ReportArticleModal({
    target: document.body,
    props: { open: true, ...article, event }
  });
  await vi.waitFor(() => expect(radios().length).toBeGreaterThan(0));
});
afterEach(() => {
  dialog.$destroy();
  document.body.innerHTML = '';
});

it('offers the urgent reasons first, and says what they do', async () => {
  expect(radios().map((r) => r.value)).toEqual([
    'child_safety',
    'illegal',
    'nsfw',
    'spam',
    'other'
  ]);
  expect(said()).not.toContain('This report is private');
  await pick('illegal');
  expect(said()).toContain('This report is private. It goes only to Zap Cooking.');
  expect(said()).not.toContain('emergency services');
  await pick('child_safety');
  expect(said()).toContain('This report is private. It goes only to Zap Cooking.');
  expect(said()).toContain('contact your local emergency services');
});

for (const reason of ['child_safety', 'illegal'])
  it(`${reason}: sends the article's id without its address, and keeps the choice on a failure`, async () => {
    vi.mocked(submitReadsReport).mockResolvedValueOnce({ ok: false, error: 'network' });
    await pick(reason);
    for (let tries = 1; tries <= 2; tries++) {
      await vi.waitFor(() => expect(said()).toContain('Submit report'));
      submit();
      await vi.waitFor(() => expect(submitReadsReport).toHaveBeenCalledTimes(tries));
      expect(submitReadsReport).toHaveBeenLastCalledWith({
        ...article,
        naddr: '',
        reason,
        details: undefined
      });
    }
    await vi.waitFor(() => expect(radios()).toHaveLength(0));
  });

it('sends the address, and the article to check it with, for the other reasons', async () => {
  submit();
  await vi.waitFor(() => expect(submitReadsReport).toHaveBeenCalledOnce());
  expect(vi.mocked(submitReadsReport).mock.calls[0][0]).toMatchObject({
    ...article,
    event,
    reason: 'nsfw'
  });
});
