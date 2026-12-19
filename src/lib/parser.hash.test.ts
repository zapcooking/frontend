// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/nostr', () => ({ ndk: { subscribe: vi.fn() } }));
vi.mock('$lib/profileResolver', () => ({
  resolveProfileByPubkey: vi.fn().mockResolvedValue(null)
}));

import {
  createMarkdown,
  extractAndGroupDirections,
  parseMarkdownForEditing,
  validateMarkdownTemplate
} from './parser';

type Parsed = ReturnType<typeof parseMarkdownForEditing>;

/** What the edit forms publish, from what they loaded. */
const saved = (r: Parsed) =>
  createMarkdown(
    r.chefNotes ?? '',
    r.information?.prepTime ?? '',
    r.information?.cookTime ?? '',
    r.information?.servings ?? '',
    r.ingredients.map((i) => `- ${i}\n`).join(''),
    r.directions.map((d, i) => `${i + 1}. ${d}\n`).join(''),
    r.additionalMarkdown ?? ''
  );
/** The strict reader: the recipe page, and whether a post is a recipe. */
const strict = (markdown: string): Parsed => {
  const r = validateMarkdownTemplate(markdown);
  if (typeof r === 'string') throw new Error(r);
  return r;
};
/** The reader behind Edit Recipe and /fork. */
const lenient = (markdown: string) => parseMarkdownForEditing(markdown, { keepEveryLine: true });

const full: Parsed = {
  chefNotes: 'Use pan #2.\n\n### Timing\nStart early. See #sourdough.',
  information: { prepTime: '10 min (#1)', cookTime: '20 min', servings: '4' },
  ingredients: ['1 #10 can tomatoes', '#00 flour', 'salt'],
  directions: [
    'Mix.',
    'Coil fold #1: rest.',
    'Coil fold # 2: rest.',
    '#3 is the last fold.',
    'Bake.'
  ],
  additionalMarkdown: 'https://example.com/bread#video\n\n### More\n- #bread'
};

describe('a # inside a recipe', () => {
  for (const [name, read] of [
    ['strict', strict],
    ['lenient', lenient]
  ] as const) {
    it(`${name}: loses nothing when read, saved and read again`, () => {
      const once = read(saved(full));
      expect(once).toEqual(full);
      expect(read(saved(once))).toEqual(full);
      expect(saved(once)).toBe(saved(full));
    });

    it(`${name}: keeps everything after a smaller heading in a list`, () => {
      const r = read(
        '## Ingredients\n\n- flour\n### Sauce\n- milk\n\n## Directions\n\n1. Mix.\n### Sauce\n1. Warm the milk.\n2. Stir it in.\n'
      );
      // Only the reader whose result is published keeps the heading itself.
      expect(r.ingredients.filter((i) => i !== '### Sauce')).toEqual(['flour', 'milk']);
      if (name === 'lenient') expect(r.ingredients).toContain('### Sauce');
      expect(r.directions).toEqual(['Mix.', '### Sauce', 'Warm the milk.', 'Stir it in.']);
      expect(read(saved(r))).toEqual(r);
    });
  }

  it('shows every step on the recipe page', () => {
    const steps = extractAndGroupDirections(saved(full)).directions[0].steps;
    expect(steps.map((s) => s.text)).toEqual(full.directions);
    expect(steps.map((s) => s.number)).toEqual([1, 2, 3, 4, 5]);
  });

  it('shows the steps after a # when only a step has one', () => {
    const markdown = saved({ ingredients: ['flour'], directions: full.directions });
    const steps = extractAndGroupDirections(markdown).directions[0].steps;
    expect(steps.map((s) => s.text)).toEqual(full.directions);
  });

  it('keeps short lines when a recipe is opened for editing', () => {
    const r = lenient('## Ingredients\n- egg\n\n## Directions\n1. Boil.\nEnjoy!\n');
    expect(r.directions).toEqual(['Boil.', 'Enjoy!']);
  });

  it('keeps a recipe readable when plain text follows a #', () => {
    const r = strict('## Ingredients\n- egg\n\n## Directions\n1. Fold #1.\nRest it.\n2. Bake.');
    expect(r.directions).toEqual(['Fold #1.', 'Rest it.', 'Bake.']);
  });
});

describe('a recipe with more than one list, opened for editing', () => {
  const soup = (extra: string) =>
    `## Ingredients\n- 2 plums\n- 1 egg\n\n${extra}\n\n## Directions\n1. Stir.\n2. Bake.\n`;
  const cases: [string, string, Partial<Parsed>][] = [
    [
      'a longer Ingredients heading',
      soup('## Ingredients for the sauce\n- 1 cup milk'),
      { ingredients: ['2 plums', '1 egg', '### Ingredients for the sauce', '1 cup milk'] }
    ],
    [
      'two plain Ingredients sections',
      soup('## Ingredients\n- 1 cup milk'),
      { ingredients: ['2 plums', '1 egg', '1 cup milk'] }
    ],
    [
      'a longer Directions heading',
      `${soup('')}\n## Directions for the sauce\n1. Warm the milk.\n2. Pour.\n`,
      {
        directions: ['Stir.', 'Bake.', '### Directions for the sauce', 'Warm the milk.', 'Pour.']
      }
    ],
    [
      "a longer Chef's notes heading",
      soup("## Chef's notes and tips\nServe warm."),
      { chefNotes: "### Chef's notes and tips\nServe warm." }
    ],
    [
      "an empty Chef's notes",
      `## Chef's notes\n\n${soup('')}`,
      { chefNotes: '', ingredients: ['2 plums', '1 egg'] }
    ],
    [
      "the cook's own headings in the notes",
      `## Chef's notes\n\n## Origin\nAlbania.\n\n## 🍽 Serving\nWarm.\n\n${soup('')}`,
      { chefNotes: '## Origin\nAlbania.\n\n## 🍽 Serving\nWarm.', ingredients: ['2 plums', '1 egg'] }
    ],
    [
      "the cook's own headings in Additional Resources",
      `${soup('')}\n## Additional Resources\nA book.\n\n## Video\nhttps://example.com\n`,
      { additionalMarkdown: 'A book.\n\n## Video\nhttps://example.com' }
    ],
    [
      'an empty Details right above the ingredients',
      `## Details\n${soup('')}`,
      { ingredients: ['2 plums', '1 egg'] }
    ],
    [
      'two Additional Resources sections',
      `${soup('')}\n## Additional Resources\nOne.\n\n## Additional Resources\nTwo.\n`,
      { additionalMarkdown: 'One.\n\nTwo.' }
    ]
  ];
  for (const [what, markdown, want] of cases) {
    it(`keeps ${what}`, () => {
      const r = lenient(markdown);
      expect(r).toMatchObject(want);
      // All that the recipe page's reader takes from it is there.
      const page = strict(markdown);
      expect(page.ingredients.filter((x) => !r.ingredients.includes(x))).toEqual([]);
      expect(page.directions.filter((x) => !r.directions.includes(x))).toEqual([]);
      // And it's still there after saving.
      expect(strict(saved(r)).ingredients).toEqual(page.ingredients);
      expect(lenient(saved(r))).toEqual({ ...r, chefNotes: r.chefNotes || undefined });
    });
  }

  it('writes a smaller heading back as a heading, and keeps counting steps', () => {
    const md = createMarkdown(
      '',
      '',
      '',
      '',
      '- egg\n- ### Sauce\n- milk\n- #00 flour\n',
      '1. Mix.\n2. ### Sauce\n3. Warm.\n4. #3 is last.\n',
      ''
    );
    expect(md).toContain('- egg\n### Sauce\n- milk\n- #00 flour\n');
    expect(md).toContain('1. Mix.\n### Sauce\n2. Warm.\n3. #3 is last.\n');
  });

  it('reads only the first plain list when the result is not published', () => {
    const r = parseMarkdownForEditing(soup('## Ingredients for the sauce\n- 1 cup milk'));
    expect(r.ingredients).toEqual(['2 plums', '1 egg']);
    const twice = parseMarkdownForEditing(soup('## Ingredients\n- 1 cup milk'));
    expect(twice.ingredients).toEqual(['2 plums', '1 egg']);
  });
});

describe('where a section ends', () => {
  it('ends at any ## heading, also one the app does not know', () => {
    const r = strict(
      '## Ingredients\n- egg\n## Directions\n1. Boil.\n## 🍽 Closing\nEnjoy.\n## Notes (mine)\n1. No step.\n'
    );
    expect(r.ingredients).toEqual(['egg']);
    expect(r.directions).toEqual(['Boil.']);
  });

  it('does not end at a ## inside a line', () => {
    const r = strict('## Ingredients\n- egg\n\n## Directions\n1. Press ## Start\n2. Bake.\n');
    expect(r.directions).toEqual(['Press ## Start', 'Bake.']);
  });

  it('keeps the last ingredient at the end of the text', () => {
    const r = strict('## Directions\n1. Boil.\n\n## Ingredients\n- egg\n- salt');
    expect(r.ingredients).toEqual(['egg', 'salt']);
  });

  it('still reads a recipe whose headings are indented', () => {
    for (const indent of ['  ', '    ', '\t'])
      for (const read of [strict, lenient])
        expect(
          read(`${indent}## Ingredients\n- egg\n\n${indent}## Directions\n1. Boil.\n`)
        ).toMatchObject({ ingredients: ['egg'], directions: ['Boil.'] });
  });

  it('still reads a recipe written with smaller headings, or Windows line ends', () => {
    const small = '### Ingredients\n- egg\n\n### Directions\n1. Boil.\n2. Peel.\n';
    expect(strict(small).directions).toEqual(['Boil.', 'Peel.']);
    expect(lenient(small)).toMatchObject({ ingredients: ['egg'], directions: ['Boil.', 'Peel.'] });
    const windows = '## Ingredients\r\n- egg\r\n\r\n## Directions\r\n1. Boil.\r\n2. Peel.\r\n';
    expect(strict(windows)).toMatchObject({ ingredients: ['egg'], directions: ['Boil.', 'Peel.'] });
    expect(lenient(windows)).toMatchObject({
      ingredients: ['egg'],
      directions: ['Boil.', 'Peel.']
    });
  });

  it('still counts a recipe with longer small headings as one', () => {
    const r = strict('### Ingredients for the cake\n- egg\n\n### Directions\n1. Boil.\n');
    expect(r).toMatchObject({ ingredients: ['egg'], directions: ['Boil.'] });
  });

  it("does not take a smaller heading inside the notes for the recipe's own section", () => {
    for (const read of [strict, lenient]) {
      const r = read(
        "## Chef's notes\nTips.\n### Ingredients\n- buy fresh\n\n## Ingredients\n- egg\n\n## Directions\n1. Boil.\n"
      );
      expect(r.chefNotes).toBe('Tips.\n### Ingredients\n- buy fresh');
      expect(r.ingredients).toEqual(['egg']);
    }
  });

  it('takes a smaller heading for a section only when that section is missing', () => {
    const list = '## Ingredients\n- egg\n\n';
    for (const read of [strict, lenient]) {
      const full = read(`${list}## Directions\n1. Boil.\n### Details\n2. Peel.\n`);
      expect(full.directions).toEqual(['Boil.', '### Details', 'Peel.']);
      const mixed = read(
        `## Chef's notes\nTips.\n### Ingredients\n- fresh\n\n${list}### Directions\n1. Boil.\n`
      );
      expect(mixed).toMatchObject({
        chefNotes: 'Tips.\n### Ingredients\n- fresh',
        ingredients: ['egg'],
        directions: ['Boil.']
      });
    }
  });

  it('still refuses loose text and wrong numbering when there is no #', () => {
    const start = '## Ingredients\n- egg\n\n## Directions\n1. Boil.\n';
    expect(typeof validateMarkdownTemplate(`${start}Then rest.\n`)).toBe('string');
    expect(typeof validateMarkdownTemplate(`${start}3. Peel.\n`)).toBe('string');
    expect(typeof validateMarkdownTemplate('An article.\n\n## Why\nBecause.')).toBe('string');
  });
});
