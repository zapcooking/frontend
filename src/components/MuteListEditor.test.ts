// @vitest-environment jsdom

/** What the mute list editor offers when a read fails, and what a Save sends. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ME = 'a'.repeat(64);

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/muteListStore', () => ({
  muteListStore: { invalidate: vi.fn(), load: vi.fn(async () => {}) }
}));
vi.mock('$lib/profileResolver', () => ({
  resolveProfileByPubkey: async () => null,
  getDisplayName: () => ''
}));
vi.mock('$lib/mutableIntegration', () => ({
  fetchMuteListWithStatus: vi.fn(),
  parseMuteListEvent: vi.fn(),
  saveMuteChanges: vi.fn()
}));

import {
  fetchMuteListWithStatus,
  parseMuteListEvent,
  saveMuteChanges
} from '$lib/mutableIntegration';
import MuteListEditor from './MuteListEditor.svelte';

const words = (...values: string[]) => ({
  pubkeys: [],
  words: values.map((value) => ({ type: 'word' as const, value, private: false })),
  tags: [],
  threads: []
});
const settled = () => new Promise((r) => setTimeout(r, 0));
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const button = (name: RegExp) =>
  [...document.querySelectorAll('button')].find((b) => name.test(b.textContent!.trim()));

let editor: MuteListEditor;
async function open() {
  editor = new MuteListEditor({ target: document.body, props: { pubkey: ME } });
  await settled();
}
async function removeFirstWord() {
  button(/^Words/)!.click();
  await settled();
  document.querySelector<HTMLElement>('button[title="Unmute"]')!.click();
  await settled();
}

beforeEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
  vi.mocked(fetchMuteListWithStatus).mockResolvedValue({ status: 'found', event: {} as never });
  vi.mocked(parseMuteListEvent).mockResolvedValue(words('first word', 'two'));
});
afterEach(() => editor.$destroy());

it("shows an error with a retry, and no Save, when the list can't be read", async () => {
  vi.mocked(fetchMuteListWithStatus).mockResolvedValueOnce({ status: 'unavailable' });
  await open();
  expect(text()).toContain('Failed to load mute list.');
  expect(button(/save|publish/i)).toBeUndefined();
  button(/^Try again$/)!.click();
  await settled();
  expect(text()).not.toContain('Failed to load');
});

it('saves the change against what was loaded, then shows the list that is there', async () => {
  vi.mocked(saveMuteChanges).mockResolvedValue(words('two', 'from another device'));
  await open();
  await removeFirstWord();
  button(/save|publish/i)!.click();
  await settled();
  expect(saveMuteChanges).toHaveBeenCalledWith(words('first word', 'two'), words('two'), ME);
  expect(text()).toContain('from another device');
});

it('keeps what the member changed when it was not saved, and says why', async () => {
  vi.mocked(saveMuteChanges).mockRejectedValue(new Error('Nothing was changed.'));
  await open();
  await removeFirstWord();
  button(/save|publish/i)!.click();
  await settled();
  expect(text()).toContain('Nothing was changed.');
  expect(text()).toContain('Unsaved changes');
  expect(text()).not.toContain('first word');
});
