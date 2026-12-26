/** A preview names the posts it links to, except the hidden ones. */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { nip19 } from 'nostr-tools';
import { setHiddenList } from './blockedAccounts';
import { nameLinks, peopleLinkedIn, postsLinkedIn, type LinkedPost } from './notificationRefs';

const ID = '1'.repeat(64);
const AUTHOR = 'a'.repeat(64);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const note = nip19.noteEncode(ID);
const recipe = nip19.naddrEncode({ kind: 30023, pubkey: AUTHOR, identifier: 'pie' });
const person = nip19.npubEncode(AUTHOR);
const post: LinkedPost = { id: ID, pubkey: AUTHOR, title: 'Plum Pie' };
const text = `Look, nostr:${person}: nostr:${note} and nostr:${recipe}`;
const named = (hidden: string[] = []) =>
  nameLinks(text, {
    people: { [person]: 'Ana' },
    posts: { [note]: post, [recipe]: post },
    hidden: new Set(hidden)
  });

afterEach(() => setHiddenList({ accounts: [], posts: [], addresses: [] }));

describe('the links in a preview', () => {
  it('are found once each', () => {
    expect(peopleLinkedIn(`${text} ${text}`)).toEqual([person]);
    expect(postsLinkedIn(`${text} ${text}`)).toEqual([note, recipe]);
  });

  it('get a name or a title, or plain words until there is one', () => {
    expect(named()).toBe('Look, @Ana: "Plum Pie" and "Plum Pie"');
    expect(nameLinks(text, { people: {}, posts: {}, hidden: new Set() })).toBe(
      'Look, @someone: a post and a recipe'
    );
  });

  it('get no title for a post hidden on this device, by its address either', () => {
    expect(named([ID])).toBe('Look, @Ana: a post and a recipe');
  });

  it('get no title for what is hidden for everyone, and get it back after an undo', () => {
    setHiddenList({ accounts: [hash(AUTHOR)], posts: [], addresses: [] });
    expect(named()).toBe('Look, @Ana: a post and a recipe');
    setHiddenList({ accounts: [], posts: [], addresses: [hash(`30023:${AUTHOR}:pie`)] });
    expect(named()).toBe('Look, @Ana: "Plum Pie" and a recipe');
    setHiddenList({ accounts: [], posts: [], addresses: [] });
    expect(named()).toBe('Look, @Ana: "Plum Pie" and "Plum Pie"');
  });
});
