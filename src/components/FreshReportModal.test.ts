// @vitest-environment jsdom

/** The real dialog, opened for one post after another as Fresh, Bites and Plated do. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

const ME = 'a'.repeat(64);
const AUTHOR = 'd'.repeat(64);

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({ signer: {} }), userPublickey: writable('') };
});
vi.mock('$lib/toast', () => ({ showToast: vi.fn() }));
vi.mock('$lib/muteToggle', () => ({ setPubkeyMuted: vi.fn() }));
vi.mock('$lib/postRelays', () => ({ reportRelays: async () => ({ confirm: [], also: [] }) }));
vi.mock('$lib/reads/moderationClient', () => ({ submitReadsReport: vi.fn() }));
vi.mock('$lib/freshFeed/social', async (original: () => Promise<object>) => ({
  ...(await original()),
  sendReport: vi.fn()
}));

import { userPublickey } from '$lib/nostr';
import { showToast } from '$lib/toast';
import { setPubkeyMuted } from '$lib/muteToggle';
import { sendReport } from '$lib/freshFeed/social';
import { submitReadsReport } from '$lib/reads/moderationClient';
import { hiddenPosts } from '$lib/deletedPosts';
import FreshReportModal from './FreshReportModal.svelte';

const account = userPublickey as Writable<string>;
const PRIVATE = 'This report is private. It goes only to Zap Cooking';
const EMERGENCY = 'contact your local emergency services';
const PUBLIC = "This report goes to Zap Cooking, and it's also public.";
const post = (c: string) => ({
  id: c.repeat(64),
  pubkey: AUTHOR,
  kind: 1,
  created_at: 1,
  tags: [],
  content: 'x',
  sig: ''
});

let dialog: FreshReportModal;
const form = () => document.querySelector('form');
const said = () => form()?.textContent?.replace(/\s+/g, ' ') ?? '';
const reason = () => form()?.querySelector<HTMLInputElement>('input[type=radio]:checked')?.value;
const offersMute = () => said().includes('Also mute this person');
const closed = () => vi.waitFor(() => expect(form()).toBeNull());

async function open(c: string) {
  dialog.$set({ post: post(c), open: true });
  await vi.waitFor(() => expect(form()).not.toBeNull());
}
async function pick(value: string) {
  form()!.querySelector<HTMLInputElement>(`input[value=${value}]`)!.click();
  await Promise.resolve();
}
const cancel = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click();
const send = () => form()!.dispatchEvent(new Event('submit', { cancelable: true }));

beforeEach(() => {
  account.set(ME);
  vi.mocked(showToast).mockClear();
  vi.mocked(sendReport).mockReset();
  vi.mocked(submitReadsReport).mockReset().mockResolvedValue({ ok: true });
  // jsdom has no Web Animations, which the dialog's transitions use.
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  // jsdom's frame times run behind performance.now() by however long it took to start, so
  // on a busy machine a dialog would take over a second to close.
  vi.stubGlobal('requestAnimationFrame', (run: (now: number) => void) =>
    setTimeout(() => run(performance.now()), 0)
  );
  dialog = new FreshReportModal({ target: document.body });
});
afterEach(() => {
  dialog.$destroy();
  document.body.innerHTML = '';
});

let nextPost = 0;
const freshPost = () => String.fromCharCode(103 + nextPost++);

describe('the report dialog', () => {
  it('lists child safety first', async () => {
    await open('1');
    expect(form()?.querySelector('input')?.value).toBe('child_safety');
  });

  it('opens, closes, and opens again', async () => {
    await open('1');
    expect(said()).toContain(PUBLIC);
    cancel();
    await closed();
    await open('1');
  });

  it('closes when the account changes', async () => {
    await open('1');
    account.set('b'.repeat(64));
    await closed();
  });

  it('says what the picked reason does', async () => {
    await open('1');
    for (const type of ['child_safety', 'illegal']) {
      await pick(type);
      expect(said()).toContain(PRIVATE);
      expect(offersMute()).toBe(false);
      expect(said().includes(EMERGENCY)).toBe(type === 'child_safety');
    }
    await pick('profanity');
    expect(said()).toContain(PUBLIC);
    expect(offersMute()).toBe(true);
  });

  it("can't be made private once a public report may be out", async () => {
    vi.mocked(submitReadsReport).mockResolvedValue({ ok: false });
    vi.mocked(sendReport).mockResolvedValue({ status: 'unconfirmed', signed: {} } as never);
    await open(freshPost());
    send();
    await vi.waitFor(() => expect(said()).toContain("We couldn't confirm"));
    expect(form()!.querySelector('fieldset')!.disabled).toBe(true);
    expect(said()).toContain(PUBLIC);
  });

  for (const type of ['child_safety', 'illegal'])
    it(`${type}: nothing is published when ours fails, and Try again sends it to us alone`, async () => {
      const one = freshPost();
      for (const error of ['network', 'rate_limited']) {
        vi.mocked(submitReadsReport).mockResolvedValueOnce({ ok: false, error });
      }
      await open(one);
      await pick(type);
      for (let tries = 1; tries <= 2; tries++) {
        send();
        await vi.waitFor(() => expect(submitReadsReport).toHaveBeenCalledTimes(tries));
        await vi.waitFor(() => expect(said()).toContain('Try again'));
        expect(said()).toContain("Your report wasn't sent");
        expect(reason()).toBe(type);
        expect(get(hiddenPosts).has(one.repeat(64))).toBe(false);
      }
      send();
      await closed();
      const sent = vi.mocked(submitReadsReport).mock.calls.map(([report]: [object]) => report);
      expect(sent).toHaveLength(3);
      for (const report of sent)
        expect(report).toMatchObject({ reason: type, eventId: one.repeat(64) });
      expect(sendReport).not.toHaveBeenCalled();
      expect(setPubkeyMuted).not.toHaveBeenCalled();
      expect(get(hiddenPosts).has(one.repeat(64))).toBe(true);
    });

  for (const type of ['child_safety', 'illegal'])
    for (const how of ['sent', 'cancelled', 'refused'])
      it(`is public again for the next post, after a ${type} report was ${how}`, async () => {
        const [first, second] = [freshPost(), freshPost()];
        if (how === 'refused') vi.mocked(submitReadsReport).mockResolvedValueOnce({ ok: false });
        await open(first);
        await pick(type);
        if (how === 'sent') send();
        else if (how === 'refused') {
          send();
          await vi.waitFor(() => expect(said()).toContain('Try again'));
          cancel();
        } else cancel();
        await closed();
        expect(sendReport).not.toHaveBeenCalled();
        expect(get(hiddenPosts).has(first.repeat(64))).toBe(how === 'sent');

        await open(second);
        expect(reason()).toBe('spam');
        expect(said()).toContain(PUBLIC);
        expect(said()).not.toContain('private');
        expect(offersMute()).toBe(true);

        vi.mocked(showToast).mockClear();
        vi.mocked(sendReport).mockResolvedValue({ status: 'sent' } as never);
        send();
        await vi.waitFor(() => expect(sendReport).toHaveBeenCalledOnce());
        await closed();
        expect(vi.mocked(sendReport).mock.calls[0][1]).toBe('spam');
        expect(showToast).toHaveBeenCalledWith('success', 'Report sent.');
        expect(get(hiddenPosts).has(second.repeat(64))).toBe(false);
      });
});
