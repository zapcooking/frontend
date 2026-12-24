// @vitest-environment jsdom

/** The article's tag field: recipe tags are refused, and it says why. */
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null) };
});

import { tick } from 'svelte';
import ArticleMetadata from './ArticleMetadata.svelte';

let field: ArticleMetadata;
const open = (tags: string[] = []) => {
  field = new ArticleMetadata({ target: document.body, props: { tags } });
};
const input = () => document.querySelector<HTMLInputElement>('.tag-input')!;
const chips = () =>
  [...document.querySelectorAll('.tag')].map((tag) => tag.textContent!.trim().slice(1));
const note = () => document.querySelector('#recipe-tag-note')!.textContent!.trim().replace(/\s+/g, ' ');
const type = async (text: string) => {
  input().value = text;
  input().dispatchEvent(new Event('input'));
  await tick();
};
const press = async (key: string) => {
  input().dispatchEvent(new KeyboardEvent('keydown', { key }));
  await tick();
};
const leave = async () => {
  input().dispatchEvent(new Event('blur'));
  await tick();
};
afterEach(() => {
  field.$destroy();
  document.body.innerHTML = '';
});

it('refuses both recipe tags and says why, also once the field is left', async () => {
  open(['bread']);
  expect(note()).toBe('');
  for (const [typed, tag] of [
    ['zapcooking', 'zapcooking'],
    ['#Nostr Cooking', 'nostrcooking']
  ]) {
    await type(typed);
    await press('Enter');
    expect(chips()).toEqual(['bread']);
    expect(input().value).toBe('');
    expect(note()).toBe(
      `“${tag}” marks a post as a recipe, so we left it off your article.`
    );
    await leave();
    expect(note()).toContain(tag);
  }
});

it('says so when the field is left without Enter', async () => {
  open();
  await type('zapcooking');
  await leave();
  expect(chips()).toEqual([]);
  expect(note()).toContain('zapcooking');
});

it('stops saying it once something else is typed, and adds that', async () => {
  open();
  await type('zapcooking');
  await press(',');
  await type('s');
  expect(note()).toBe('');
  await type('soup');
  await press('Enter');
  expect(chips()).toEqual(['soup']);
  expect(note()).toBe('');
});

it('says why for a draft saved with one, until it is removed', async () => {
  open(['bread', 'zapcooking']);
  expect(note()).toContain('zapcooking');
  await type('soup');
  await press('Enter');
  expect(note()).toContain('zapcooking');
  document.querySelectorAll<HTMLButtonElement>('.tag-remove')[1].click();
  await tick();
  expect(chips()).toEqual(['bread', 'soup']);
  expect(note()).toBe('');
});

it('names both for a draft saved with both, each once', async () => {
  open(['zapcooking', 'bread', 'nostrcooking']);
  const both =
    '“zapcooking” and “nostrcooking” mark a post as a recipe, so we left them off your article.';
  expect(note()).toBe(both);
  await type('zapcooking');
  await press('Enter');
  expect(note()).toBe(both);
});
