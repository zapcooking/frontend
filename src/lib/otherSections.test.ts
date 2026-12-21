/**
 * Parts of a recipe the edit forms have no field for, such as `## Notes`: they come
 * back from an edit, a draft and its synced copy as they were, and where they were (#1137).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false, building: false, dev: false, version: 't' }));
vi.mock('$lib/nostr', async () => {
  const { writable, readable } = await import('svelte/store');
  return {
    userPublickey: writable('a'.repeat(64)),
    ndk: writable(null),
    ndkReady: Promise.resolve(),
    ndkConnected: readable(false),
    getNdkInstance: () => null
  };
});
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(async (_: string, plaintext: string) => ({ ciphertext: plaintext }))
}));

import { createMarkdown, parseMarkdownForEditing, validateMarkdownTemplate } from './parser';
import { encryptDraftContent, parseRecipeToDraft } from './nip37DraftService';
import { mergeDrafts, type RecipeDraft } from './draftStore';

const edit = (markdown: string) => parseMarkdownForEditing(markdown, { keepEveryLine: true });
const save = (r: ReturnType<typeof edit>) =>
  createMarkdown(
    r.chefNotes ?? '',
    r.information?.prepTime ?? '',
    r.information?.cookTime ?? '',
    r.information?.servings ?? '',
    r.ingredients.map((i) => `- ${i}\n`).join(''),
    r.directions.map((d, i) => `${i + 1}. ${d}\n`).join(''),
    r.additionalMarkdown ?? '',
    r.otherSections
  );
const NOTES = '## Notes\n\nFirst line.\n\n  - kept *as is*\n1) odd';
const RECIPE = `# Cake

A line first.

## Details

- 🍳 Cook time: 10 min

## Storage

Two days.

## Ingredients

- egg

## Equipment

- pan

## Directions

1. Bake.

${NOTES}

## Wine

Red.

## Additional Resources

https://x.example
`;

describe('sections the app does not know', () => {
  it('come back from an edit word for word, each where it was', () => {
    const r = edit(RECIPE);
    expect(r.otherSections).toEqual([
      { after: '', text: '# Cake\n\nA line first.' },
      { after: 'Details', text: '## Storage\n\nTwo days.' },
      { after: 'Ingredients', text: '## Equipment\n\n- pan' },
      { after: 'Directions', text: NOTES },
      { after: 'Directions', text: '## Wine\n\nRed.' }
    ]);
    expect(save(r).trim().replace(/\n+/g, '\n')).toBe(RECIPE.trim().replace(/\n+/g, '\n'));
    expect(save(r)).toContain(NOTES);
    expect(save(edit(save(r)))).toBe(save(r));
    expect(typeof validateMarkdownTemplate(save(r))).toBe('object');
  });

  it('stay in place when the section before them is emptied in the form', () => {
    const r = { ...edit(RECIPE), information: undefined, ingredients: [] } as unknown as ReturnType<
      typeof edit
    >;
    expect(save(r).match(/^#+ .*$/gm)).toEqual([
      '# Cake',
      '## Storage',
      '## Equipment',
      '## Directions',
      '## Notes',
      '## Wine',
      '## Additional Resources'
    ]);
  });

  it('are written out wherever they say they go', () => {
    for (const after of ["Chef's notes", 'Additional Resources'] as const)
      expect(createMarkdown('', '', '', '', '', '', '', [{ after, text: NOTES }])).toContain(NOTES);
  });

  it('after the two free-text fields stay part of that text, once', () => {
    for (const name of ["Chef's notes", 'Additional Resources']) {
      const out = save(
        edit(`## ${name}\n\nText.\n\n## Extra\n\nMore.\n\n## Directions\n\n1. Bake.\n`)
      );
      expect(out.match(/## Extra\n\nMore\./g)).toHaveLength(1);
    }
  });

  it('are not returned when they would not be saved, or when there are none', () => {
    expect(parseMarkdownForEditing(RECIPE).otherSections).toBeUndefined();
    expect(
      edit('## Ingredients\n- egg\n\n## Directions\n1. Bake.\n').otherSections
    ).toBeUndefined();
  });
});

describe('Details lines the form has no field for', () => {
  const rest = '\n## Ingredients\n\n- egg\n\n\n## Directions\n\n1. Bake.\n';
  const total = '- ⏱️ Total time: $& 1 hour';
  const full = `\n## Details\n\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: 10 min\n${total}\n- 🍽️ Servings: 2\n${rest}`;

  it('come back as they were, where they were', () => {
    expect(save(edit(full))).toBe(full);
    const noOthers = `\n## Details\n\n${total}\n- 🍽️ Yield: 2 cups\n${rest}`;
    expect(save(edit(noOthers))).toBe(noOthers);
  });

  it('stay when the times change or are emptied', () => {
    const r = edit(full);
    r.information = { prepTime: '', cookTime: '', servings: '' };
    expect(save(r)).toBe(`\n## Details\n\n${total}\n${rest}`);
    r.information = { prepTime: '', cookTime: '2 hours', servings: '' };
    expect(save(r)).toContain(`- 🍳 Cook time: 2 hours\n${total}\n`);
  });

  it('keep text around them, and a second Details section', () => {
    const out = save(
      edit(
        `## Details\n\nOverview.\n\n* ⏲️ Prep time: 5 min\nServes many.\n${rest}\n## Details for two\n\n- half\n`
      )
    );
    for (const text of ['Overview.', 'Serves many.', '### Details for two\n\n- half'])
      expect(out.split(text)).toHaveLength(2);
    expect(out).not.toMatch(/^[-*]\s*$/m);
    expect(save(edit(out))).toBe(out);
  });

  it('add nothing when there are none', () => {
    expect(edit(full.replace(`${total}\n`, '')).otherSections).toBeUndefined();
  });

  it('are in a synced draft', async () => {
    const { otherSections } = edit(full);
    const event = JSON.parse(await encryptDraftContent(draft({ otherSections }), 'a'.repeat(64)));
    expect(parseRecipeToDraft(event).otherSections).toEqual(otherSections);
  });
});

const draft = (extra: Partial<RecipeDraft> = {}): RecipeDraft => ({
  id: 'draft_1',
  title: 'Cake',
  images: [],
  tags: [],
  summary: '',
  chefsnotes: '',
  preptime: '',
  cooktime: '',
  servings: '',
  ingredients: ['egg'],
  directions: ['Bake.'],
  additionalMarkdown: '',
  createdAt: 1000,
  updatedAt: 1000,
  ...extra
});

describe('a synced draft', () => {
  it('keeps the first date and the original link of a published recipe', async () => {
    const from = { publishedAt: 1425463200, sourceUrl: 'https://made-up.blog/soup/' };
    expect(await sync(draft(from))).toMatchObject(from);
    expect((await sync(draft())).publishedAt).toBeUndefined();
  });

  const sync = async (
    d: RecipeDraft,
    change = (_: { content: string; tags: string[][] }) => {}
  ) => {
    const event = JSON.parse(await encryptDraftContent(d, 'a'.repeat(64)));
    change(event);
    return parseRecipeToDraft(event, d.id);
  };

  it('keeps these parts exactly', async () => {
    const parts = {
      chefsnotes: 'One.\n\n## Tip\n\nTwo.',
      additionalMarkdown: 'https://x.example\n\nNo heading.',
      otherSections: [{ after: 'Directions' as const, text: NOTES }]
    };
    expect(await sync(draft(parts))).toMatchObject({ ...parts, directions: ['Bake.'] });
  });

  it("does not take headings in the notes for the recipe's own lists", async () => {
    for (const [heading, line] of [
      ['## Ingredients (Spices)', '- cardamom'],
      ['## Steps to prepare ahead', '1. Crush the spices.']
    ]) {
      const chefsnotes = `Tips.\n\n${heading}\n\n${line}`;
      const lists = { ingredients: ['milk', 'tea'], directions: ['Boil.', 'Strain.'] };
      const mine = draft({ chefsnotes, ...lists, additionalMarkdown: chefsnotes });
      expect(await sync(mine)).toMatchObject({
        chefsnotes,
        ...lists,
        additionalMarkdown: chefsnotes
      });
      // Also when another app has changed the text, so the exact copy isn't used.
      const changed = await sync(mine, (e) => (e.content = e.content.replace('milk', 'oat milk')));
      expect(changed).toMatchObject({
        ingredients: ['oat milk', 'tea'],
        directions: lists.directions
      });
      expect(changed.chefsnotes).toContain(line);
      expect(changed.additionalMarkdown.trim()).toBe(chefsnotes);
    }
  });

  it("with its text changed by another app shows that app's version", async () => {
    const otherSections = [{ after: 'Directions' as const, text: NOTES }];
    const mine = draft({
      chefsnotes: 'Old.',
      additionalMarkdown: '## Link\n\nOld.',
      otherSections
    });
    for (const [from, to, chefsnotes, additionalMarkdown] of [
      ["## Chef's Notes\nOld.", "## Chef's Notes\nNew.", 'New.', '## Link\n\nOld.'],
      ["## Chef's Notes\nOld.\n", '', '', '## Link\n\nOld.'],
      ['## Link\n\nOld.', '## Link\n\nNew.', 'Old.', '## Link\n\nNew.']
    ]) {
      const r = await sync(mine, (e) => {
        expect(e.content).toContain(from);
        e.content = e.content.replace(from, to);
      });
      expect(r.chefsnotes).toBe(chefsnotes);
      expect(r.additionalMarkdown.replace(/\n+/g, '\n\n')).toBe(additionalMarkdown);
      // The text never had these, so no other app can have changed them.
      expect(r.otherSections).toEqual(otherSections);
    }
  });

  it('with a broken list in the copy uses the text', async () => {
    for (const bad of ['egg', [1], null]) {
      const r = await sync(draft(), (e) => {
        e.tags.find(([name]) => name === 'zapcooking-exact')![1] = JSON.stringify({
          ingredients: bad,
          directions: bad
        });
      });
      expect(r).toMatchObject({ ingredients: ['egg'], directions: ['Bake.'] });
    }
  });

  it('from before the resources had a heading is read as before', () => {
    const content = '## Directions\n1. Bake.\n\n## Link\nhttps://x.example';
    expect(parseRecipeToDraft({ kind: 30023, content, tags: [] }).additionalMarkdown).toBe(
      '## Link\nhttps://x.example'
    );
  });

  it('from an older version or another app is read as before', async () => {
    const without = (e: { tags: string[][] }) => {
      e.tags = e.tags.filter(([name]) => name !== 'zapcooking-exact');
    };
    const r = await sync(draft({ chefsnotes: 'One.' }), without);
    expect(r.chefsnotes).toBe('One.');
    expect(r.otherSections).toBeUndefined();
  });

  it('with a broken copy of them still opens', async () => {
    for (const value of [
      '{',
      'null',
      '{"chefsnotes":1,"otherSections":[null,{"after":"Details"}]}'
    ]) {
      const r = await sync(draft({ chefsnotes: 'One.' }), (e) => {
        e.tags.find(([name]) => name === 'zapcooking-exact')![1] = value;
      });
      expect(r.chefsnotes).toBe('One.');
      expect(r.otherSections ?? []).toEqual([]);
    }
  });

  it('that has lost them does not take them from this device', () => {
    const otherSections = [{ after: 'Directions' as const, text: NOTES }];
    const mine = (updatedAt: number, extra = {}) => draft({ updatedAt, ...extra });
    for (const [local, remote] of [
      [mine(1000, { otherSections }), mine(9000)],
      [mine(9000, { otherSections }), mine(1000)],
      [mine(9000), mine(1000, { otherSections })]
    ]) {
      const [merged] = mergeDrafts(
        [{ ...local, syncStatus: 'local' }],
        [
          {
            id: remote.id,
            draft: remote,
            eventId: 'e',
            draftType: 'recipe',
            createdAt: remote.updatedAt,
            expiresAt: null
          }
        ]
      );
      expect(merged.otherSections).toEqual(otherSections);
    }
  });
});
