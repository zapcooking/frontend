/** A blog's recipe becomes ours with nothing lost. Every recipe and blog here is made up. */
import { describe, expect, it, vi } from 'vitest';
import { publishedAt } from '$lib/kitchenPage/kitchenPage';
import { recipePublishedAt, recipeSourceUrl } from '$lib/recipeAddress';
import { createMarkdown, parseMarkdownForEditing } from '$lib/recipeValidator';
import { buildCookSession } from '$lib/souschef/cook/session';
import { parseIngredientsFromRecipe } from '$lib/utils/ingredientParser';
import {
  blogRecipeTags,
  blogRecipeText,
  dateOf,
  importPage,
  originalUrl,
  readPage,
  readsBack,
  timeOf,
  type Imported
} from './blogRecipe';
import { lineOf, linesOf } from './text';

vi.mock('$app/environment', () => ({ browser: false }));

const URL_ = 'https://made-up.blog/plum-cake/';
const NOW = Date.parse('2026-12-20T12:00:00Z');
const base = {
  '@type': 'Recipe',
  name: 'Plum cake',
  description: 'A made-up cake.',
  image: 'https://made-up.blog/cake.jpg',
  datePublished: '2015-03-04T10:00:00+00:00',
  prepTime: 'PT20M',
  cookTime: 'PT1H20M',
  recipeYield: '8 servings',
  recipeIngredient: ['1 cup flour', '2 eggs'],
  recipeInstructions: ['Mix it.', 'Bake it.']
};
const html = (data: unknown, head = '') =>
  `<!doctype html><html><head>${head}<script type="application/ld+json">${JSON.stringify(data)}</script></head><body><p>My long story.</p></body></html>`;
const all = (data: unknown, head = '', url = URL_, sitemapDate?: string) =>
  importPage(readPage(html(data, head)), url, { now: NOW, sitemapDate });
const one = (changes: object = {}, ...rest: [string?, string?, string?]): Imported => {
  const found = all({ ...base, ...changes }, ...rest);
  expect(found).toHaveLength(1);
  return found[0];
};
const steps = (recipeInstructions: unknown) => one({ recipeInstructions }).recipe.directions;

describe('an ordinary recipe', () => {
  it('becomes ours, ready to publish', () => {
    const { recipe, content, reasons } = one();
    expect(reasons).toEqual([]);
    expect(recipe).toEqual({
      title: 'Plum cake',
      summary: 'A made-up cake.',
      preptime: '20 min',
      cooktime: '1 hr 20 min',
      servings: '8 servings',
      ingredients: ['1 cup flour', '2 eggs'],
      directions: ['Mix it.', 'Bake it.'],
      parts: [],
      image: 'https://made-up.blog/cake.jpg',
      publishedAt: Date.parse('2015-03-04T10:00:00Z') / 1000,
      sourceUrl: URL_
    });
    expect(content).toContain('1. Mix it.\n2. Bake it.\n');
    expect(content).toContain(`Original recipe: <${URL_}>`);
    expect(content).not.toContain('story');
  });

  it('has the tags our recipes have, and the page sorts it by its first date', () => {
    const { recipe } = one();
    const tags = blogRecipeTags(recipe, 'plum-cake-abc');
    expect(tags).toEqual([
      ['d', 'plum-cake-abc'],
      ['title', 'Plum cake'],
      ['r', URL_],
      ['t', 'zapcooking'],
      ['t', 'zapcooking-plum-cake-abc'],
      ['summary', 'A made-up cake.'],
      ['image', 'https://made-up.blog/cake.jpg'],
      ['published_at', String(recipe.publishedAt)]
    ]);
    expect(publishedAt({ tags, created_at: NOW / 1000 })).toBe(recipe.publishedAt);
    expect(recipePublishedAt(tags)).toBe(recipe.publishedAt);
    expect(recipeSourceUrl(tags)).toBe(URL_);
  });

  it('loses nothing when it’s edited and saved', () => {
    const { recipe, content } = one({
      recipeIngredient: ['#10 can of plums', '1 * 2 cup_flour_', '- 1 egg', '½ tsp salt: fine'],
      recipeInstructions: ['Coil fold #1: rest.', 'Bake at 350. Cool.', '2 minutes later, eat.']
    });
    const edit = parseMarkdownForEditing(content, { keepEveryLine: true });
    const saved = createMarkdown(
      edit.chefNotes ?? '',
      edit.information!.prepTime,
      edit.information!.cookTime,
      edit.information!.servings,
      edit.ingredients.map((i) => `- ${i}\n`).join(''),
      edit.directions.map((s, i) => `${i + 1}. ${s}\n`).join(''),
      edit.additionalMarkdown ?? '',
      edit.otherSections
    );
    expect(saved.trim()).toBe(content.trim());
    expect(edit.ingredients).toEqual(recipe.ingredients);
    expect(edit.directions).toEqual(recipe.directions);
  });
});

it('cook mode and grocery lists get every ingredient and step', () => {
  const { recipe, content } = one({
    recipeIngredient: ['#10 can of plums', '2 eggs', '1 1/2 cups flour', 'salt: to taste'],
    recipeInstructions: ['Coil fold #1.', 'Mix the eggs: gently.', 'Bake.']
  });
  const cooking = buildCookSession({ title: recipe.title, content }, { servings: 16, swaps: [] });
  if (cooking.status !== 'ok') throw new Error(cooking.status);
  const { session } = cooking;
  expect(session.ingredients.map((i) => i.original)).toEqual(recipe.ingredients);
  expect(session.steps.map((s) => s.text)).toEqual(recipe.directions);
  expect(session.scaling).toBe('scaled');
  expect(session.ingredients[1].display).toBe('4 eggs');
  expect(parseIngredientsFromRecipe(content).map((i) => i.originalText)).toEqual(
    recipe.ingredients
  );
});

describe('text', () => {
  it('has no invisible characters', () => {
    expect(lineOf('\ufeff1\u200b cup\u2060 flour')).toBe('1 cup flour');
  });
  it('turns web codes into characters, even when they were coded twice', () => {
    expect(lineOf('&frac12; cup cr&egrave;me &amp; 2&nbsp;tbsp &#8211; &#x2153;')).toBe(
      '½ cup crème & 2 tbsp – ⅓'
    );
    expect(lineOf('&amp;frac12; cup')).toBe('½ cup');
    expect(lineOf('salt &amp; pepper')).toBe('salt & pepper');
  });
  it('removes HTML, and keeps the words of links', () => {
    expect(lineOf('1 cup <a href="https://shop.example">rye <b>flour</b></a><!-- ad -->')).toBe(
      '1 cup rye flour'
    );
    expect(lineOf('Mix.<script>x()</script><style>p{}</style>')).toBe('Mix.');
    expect(lineOf('Bake if < 5 cm & > 2 cm')).toBe('Bake if < 5 cm & > 2 cm');
  });
  it('removes HTML that’s written in web codes', () => {
    expect(linesOf('&lt;p&gt;Mix it.&lt;/p&gt;')).toEqual(['Mix it.']);
    expect(
      linesOf('&lt;ol&gt;&lt;li&gt;Mix.&lt;/li&gt;&lt;li&gt;Bake.&lt;/li&gt;&lt;/ol&gt;')
    ).toEqual(['Mix.', 'Bake.']);
    expect(lineOf('1 cup &lt;a href="https://shop.example"&gt;rye&lt;/a&gt; flour')).toBe(
      '1 cup rye flour'
    );
    expect(lineOf('Cook to &lt;b160F, then rest.')).toBe('Cook to <b160F, then rest.');
  });
  it('finds only the breaks the blog made', () => {
    expect(linesOf('One. Two.<br>Three.</p><p>Four.\n\nFive.')).toEqual([
      'One. Two.',
      'Three.',
      'Four.',
      'Five.'
    ]);
    expect(linesOf(null)).toEqual([]);
  });
});

describe('words we can’t use', () => {
  const step = (x: object) => ({ '@type': 'HowToStep', ...x });
  const reasons = (data: object) => one(data).reasons;
  it('are never lost without saying so', () => {
    const lost: object[] = [
      {
        recipeInstructions: [
          step({ text: 'Make batter.', itemListElement: [{ text: 'Mix flour.' }, 'Use a spoon.'] })
        ]
      },
      {
        recipeInstructions: [
          {
            '@type': 'HowToSection',
            text: 'Heat the oven first.',
            itemListElement: [step({ text: 'Mix.' })]
          }
        ]
      },
      { recipeInstructions: [step({ name: 'Mix', description: 'Mix flour and eggs.' })] },
      { recipeInstructions: [step({ text: 'Mix.', somethingNew: { deep: ['Then rest.'] } })] },
      { recipeIngredient: [{ '@type': 'ItemList', name: 'Eggs', itemListElement: ['2 eggs'] }] },
      { recipeIngredient: ['1 cup flour', ['2 eggs']] },
      { recipeInstructions: ['Cook to <b160F, then rest.', 'Eat.'] },
      { recipeInstructions: ['Bake if temp<x and done.', 'Eat.'] },
      { recipeIngredient: ['1 egg &lt;b50g &amp;nbsp; or so', '1 plum'] },
      { name: 'Cake <b160F' },
      { description: 'Cold <b160F' }
    ];
    for (const data of lost) expect(reasons(data), JSON.stringify(data)).toContain('unreadable');
  });
  it('aren’t pictures, links, numbers, or a name or text given twice', () => {
    const used: object[] = [
      {
        recipeInstructions: [
          step({
            '@id': '#s1',
            name: 'Mix the flour…',
            text: '<p>Mix the <b>flour</b> and eggs.</p>',
            url: `${URL_}#s1`,
            image: { url: 'https://made-up.blog/1.jpg', caption: 'Mixing' },
            position: '1',
            itemListElement: [{ text: 'Mix the flour' }, { text: 'and eggs.' }]
          }),
          step({ name: 'Step 2', text: 'Bake.' })
        ]
      },
      { recipeInstructions: ['1. Mix.', '2. Bake.'] },
      { recipeInstructions: 'Step 1: Mix.\nStep 2: Bake at < 180 C.' },
      { recipeIngredient: ['1 cup <a href="https://shop.example">flour</a><br/>', '2 < 3 eggs'] }
    ];
    for (const data of used) expect(reasons(data), JSON.stringify(data)).toEqual([]);
  });
});

it('ingredients in one block are a line each, but a break inside one is a space', () => {
  const ingredients = (x: unknown) => one({ recipeIngredient: x }).recipe.ingredients;
  expect(ingredients('1 cup flour\n2 eggs')).toEqual(['1 cup flour', '2 eggs']);
  expect(ingredients(['1 cup\nflour', '2 eggs'])).toEqual(['1 cup flour', '2 eggs']);
});

describe('steps', () => {
  it('in one block are split only where the blog did', () => {
    expect(steps('Mix it. Rest it.\nBake it.')).toEqual(['Mix it. Rest it.', 'Bake it.']);
    expect(steps(['<ol><li>Mix it.</li><li>Bake it.</li></ol>'])).toEqual(['Mix it.', 'Bake it.']);
    expect(steps({ '@type': 'HowToStep', text: '<p>Mix it.</p><p>Bake it.</p>' })).toEqual([
      'Mix it.',
      'Bake it.'
    ]);
    expect(steps('Mix it. Rest it. Bake it.')).toEqual(['Mix it. Rest it. Bake it.']);
  });
  it('given one by one stay whole', () => {
    expect(steps(['Mix it.<br>Rest it.', 'Bake it.'])).toEqual(['Mix it. Rest it.', 'Bake it.']);
  });
  it('don’t get two numbers', () => {
    expect(steps(['1. Mix it.', '2. Bake it.'])).toEqual(['Mix it.', 'Bake it.']);
    expect(steps('Step 1: Mix it.\nStep 2: Bake it.')).toEqual(['Mix it.', 'Bake it.']);
    expect(steps(['1) Mix it.', '2) Bake it.'])).toEqual(['Mix it.', 'Bake it.']);
  });
  it('keep a number that’s part of the words', () => {
    expect(steps(['Mix it.', '2. Bake it.'])).toEqual(['Mix it.', '2. Bake it.']);
    expect(steps(['1 cup goes in.', '2 eggs go in.'])).toEqual(['1 cup goes in.', '2 eggs go in.']);
    expect(steps(['350. That’s the heat.', '20. That’s the time.'])).toEqual([
      '350. That’s the heat.',
      '20. That’s the time.'
    ]);
    expect(steps(['1.5 cups go in.', 'Bake it.'])).toEqual(['1.5 cups go in.', 'Bake it.']);
  });
  it('keep their name when it says something new', () => {
    const step = (name: string, text?: string) => ({ '@type': 'HowToStep', name, text });
    expect(
      steps([
        step('Make the batter', 'Mix it.'),
        step('Ready!', 'Eat it.'),
        step('Bake it', 'Bake it for an hour.'),
        step('Cool it for…', 'Cool it for a day.'),
        step('Step 4', 'Slice it.'),
        step('Eat it.')
      ])
    ).toEqual([
      'Make the batter: Mix it.',
      'Ready! Eat it.',
      'Bake it for an hour.',
      'Cool it for a day.',
      'Slice it.',
      'Eat it.'
    ]);
  });
  it('can have parts of their own', () => {
    expect(
      steps([
        {
          '@type': 'HowToStep',
          itemListElement: [
            { '@type': 'HowToDirection', text: 'Mix it.' },
            { '@type': 'HowToTip', text: 'Use a spoon.' }
          ]
        },
        'Bake it.'
      ])
    ).toEqual(['Mix it. Use a spoon.', 'Bake it.']);
  });
});

describe('parts such as "For the sauce"', () => {
  const part = (name: string | undefined, ...itemListElement: unknown[]) => ({
    '@type': 'HowToSection',
    name,
    itemListElement
  });
  it('keep their names, and steps are numbered through all of them', () => {
    const { recipe, content, reasons } = one({
      recipeInstructions: [
        part('For the cake', { '@type': 'HowToStep', text: 'Mix it.' }, 'Bake it.'),
        part('For the sauce:', { '@type': 'HowToStep', text: 'Whisk it.' })
      ]
    });
    expect(reasons).toEqual([]);
    expect(recipe.directions).toEqual(['Mix it.', 'Bake it.', 'Whisk it.']);
    expect(recipe.parts).toEqual([
      { list: 'directions', name: 'For the cake', before: 0 },
      { list: 'directions', name: 'For the sauce:', before: 2 }
    ]);
    expect(content).toContain(
      '\n### For the cake\n1. Mix it.\n2. Bake it.\n### For the sauce:\n3. Whisk it.\n'
    );
  });
  it('can come after steps that have none', () => {
    const found = one({ recipeInstructions: ['Heat the oven.', part('Cake', 'Mix.', 'Bake.')] });
    expect(found.reasons).toEqual([]);
    expect(found.content).toContain('\n1. Heat the oven.\n### Cake\n2. Mix.\n3. Bake.\n');
  });
  it('can start their numbers again, but not if one is wrong', () => {
    const typed = (last: string) =>
      steps([part('Cake', '1. Mix.', '2. Bake.'), part('Sauce', '1. Whisk.', last)]);
    expect(typed('2. Pour.')).toEqual(['Mix.', 'Bake.', 'Whisk.', 'Pour.']);
    expect(typed('3. Pour.')).toEqual(['1. Mix.', '2. Bake.', '1. Whisk.', '3. Pour.']);
  });
  it('need a look when we can’t tell which steps are in them', () => {
    const unclear: unknown[][] = [
      [part('Cake', 'Mix.'), 'Serve.'],
      [part('Cake', 'Mix.'), part(undefined, 'Serve.')],
      [part('Cake', 'Mix.'), 'Cool.', part('Sauce', 'Whisk.')],
      [part('Cake'), part('Sauce', 'Whisk.')],
      [part('Cake', 'Mix.'), part('Sauce')],
      [part('Cake', part('Batter', 'Mix.'), part('Glaze', 'Whisk.'))]
    ];
    for (const [i, list] of unclear.entries())
      expect(one({ recipeInstructions: list }).reasons, String(i)).toContain('parts');
  });
  it('need a look when the name is only a line, or a heading in HTML', () => {
    const list = one({ recipeIngredient: ['1 cup flour', 'For the sauce:', '1 cup cream'] });
    expect(list.recipe.ingredients).toEqual(['1 cup flour', 'For the sauce:', '1 cup cream']);
    expect(list.reasons).toEqual(['parts']);
    expect(one({ recipeInstructions: ['For the sauce:', 'Whisk.'] }).reasons).toEqual(['parts']);
    for (const text of [
      '<h3>Sauce</h3><p>Whisk.</p>',
      '&lt;h4&gt;Sauce&lt;/h4&gt; Whisk.',
      '<p><strong>Sauce</strong></p><p>Whisk.</p>',
      'Mix.\n<b>Sauce</b>:\nWhisk.'
    ]) {
      expect(one({ recipeInstructions: text }).reasons, text).toEqual(['parts']);
      expect(one({ recipeIngredient: ['1 egg', text] }).reasons, text).toEqual(['parts']);
    }
  });
  it('aren’t found in a long sentence, or in bold words', () => {
    const step = `Mix ${'and mix '.repeat(8)}until it looks like this:`;
    expect(one({ recipeInstructions: [step, 'Bake.'] }).reasons).toEqual([]);
    expect(one({ recipeInstructions: ['<b>Mix</b> it.', 'Then <b>bake</b> it.'] }).reasons).toEqual(
      []
    );
  });
  it('without a name are just steps', () => {
    const { recipe, reasons } = one({ recipeInstructions: [part(undefined, 'Mix it.', 'Bake.')] });
    expect(recipe.directions).toEqual(['Mix it.', 'Bake.']);
    expect(recipe.parts).toEqual([]);
    expect(reasons).toEqual([]);
  });
  it('in both lists come back from every reader, in their places', () => {
    const { recipe } = one({
      recipeIngredient: ['2 eggs', '#10 can of plums', '1 cup cream'],
      recipeInstructions: ['Mix.', 'Bake.', 'Coil fold #1.']
    });
    const named = {
      ...recipe,
      parts: [
        { list: 'ingredients' as const, name: 'Cake', before: 0 },
        { list: 'ingredients' as const, name: '#1 sauce', before: 2 },
        { list: 'directions' as const, name: 'Sauce', before: 1 }
      ]
    };
    const content = blogRecipeText(named);
    expect(content).toContain(
      '### Cake\n- 2 eggs\n- #10 can of plums\n### #1 sauce\n- 1 cup cream'
    );
    expect(readsBack(named, content)).toBe(true);
    // A name that moved, changed or went missing isn't the same recipe.
    for (const i of [0, 1, 2]) {
      const other = (change: object) =>
        named.parts.map((p, n) => (n === i ? { ...p, ...change } : p));
      expect(readsBack({ ...named, parts: other({ name: 'Other' }) }, content)).toBe(false);
      expect(readsBack({ ...named, parts: named.parts.filter((_, n) => n !== i) }, content)).toBe(
        false
      );
      expect(
        readsBack({ ...named, parts: other({ before: i === 1 ? 1 : i ? 2 : 1 }) }, content)
      ).toBe(false);
    }
  });
});

it('a # anywhere loses nothing', () => {
  const { recipe, reasons } = one({
    recipeIngredient: ['#10 can of plums', '1 cup flour (#00)', '2 eggs'],
    recipeInstructions: ['Use pan #2.', 'Coil fold #1.', '#3 comes last.']
  });
  expect(recipe.ingredients).toHaveLength(3);
  expect(recipe.directions).toHaveLength(3);
  expect(reasons).toEqual([]);
});

describe('times, servings and dates', () => {
  it('reads times, and leaves missing ones empty', () => {
    const times = {
      PT80M: '1 hr 20 min',
      PT2H: '2 hr',
      P0DT0H45M: '45 min',
      P1DT2H: '1 day 2 hr',
      P2D: '2 days',
      'PT1.5H': '1 hr 30 min',
      PT90S: '1 min 30 sec',
      PT0M: '',
      PT: '',
      '': '',
      '20 minutes': '20 minutes'
    };
    for (const [code, text] of Object.entries(times)) expect(timeOf(code), code).toBe(text);
    const none = one({
      prepTime: undefined,
      cookTime: null,
      recipeYield: undefined,
      description: undefined
    });
    expect(none.recipe).toMatchObject({ preptime: '', cooktime: '', servings: '', summary: '' });
    expect(none.content).not.toContain('## Details');
    expect(none.reasons).toEqual([]);
  });
  it('takes the servings that say the most', () => {
    expect(one({ recipeYield: ['8', '8 big slices'] }).recipe.servings).toBe('8 big slices');
    expect(one({ recipeYield: 4 }).recipe.servings).toBe('4');
  });
  it('never makes up a date', () => {
    const at = (s: string) => Date.parse(s) / 1000;
    expect(dateOf('2015-03-04', NOW)).toBe(at('2015-03-04T12:00:00Z'));
    expect(dateOf('2015-03-04T10:00:00', NOW)).toBe(at('2015-03-04T10:00:00Z'));
    expect(dateOf('2015-03-04T10:00:00-05:00', NOW)).toBe(at('2015-03-04T15:00:00Z'));
    for (const bad of ['', 'March 4, 2015', '2015', '2027-01-01', '0000-00-00', '1960-01-01', null])
      expect(dateOf(bad, NOW), String(bad)).toBeNull();

    const sitemap = one({ datePublished: undefined }, '', URL_, '2016-01-02T00:00:00Z');
    expect(sitemap.recipe.publishedAt).toBe(at('2016-01-02T00:00:00Z'));
    const unknown = one({ datePublished: undefined });
    expect(unknown.reasons).toEqual(['no-date']);
    expect(blogRecipeTags(unknown.recipe, 'x').some(([t]) => t === 'published_at')).toBe(false);
  });
});

describe('the photo', () => {
  const photo = (image: unknown) => one({ image }).recipe.image;
  const at = (file: string) => `https://made-up.blog/${file}`;
  it('is the largest one given', () => {
    expect(
      photo([
        { url: at('a.jpg'), width: 300, height: 200 },
        { url: at('b.jpg'), width: '1200', height: '800' }
      ])
    ).toBe(at('b.jpg'));
    expect(photo([at('c-500x500.jpg'), at('c-1200x1200.jpg'), at('c-480x270.jpg')])).toBe(
      at('c-1200x1200.jpg')
    );
    expect(photo([at('d-500x500.jpg'), at('d.jpg')])).toBe(at('d.jpg'));
    expect(photo([at('e.jpg'), at('f.jpg')])).toBe(at('e.jpg'));
  });
  it('can be one the page describes somewhere else', () => {
    const found = all({
      '@graph': [
        { '@type': 'ImageObject', '@id': '#photo', url: '/cake.jpg?a=1&amp;b=2' },
        { ...base, image: { '@id': '#photo' } }
      ]
    });
    expect(found[0].recipe.image).toBe(at('cake.jpg?a=1&b=2'));
  });
  it('is never made up', () => {
    for (const image of [undefined, '', 'data:image/png;base64,xx', { '@id': '#gone' }, 'http://'])
      expect(one({ image })).toMatchObject({ recipe: { image: '' }, reasons: ['no-photo'] });
  });
  it('stays fast when photo references fan out across @id lists', () => {
    const ref = (id: string) => Array.from({ length: 100 }, () => ({ '@id': id }));
    const started = performance.now();
    const found = all({
      '@graph': [
        { ...base, image: ref('A') },
        { '@id': 'A', url: ref('B') },
        { '@id': 'B', url: ref('C') },
        { '@id': 'C', url: [at('cake.jpg')] }
      ]
    });
    expect(performance.now() - started).toBeLessThan(200);
    expect(found[0].recipe.image).toBe(at('cake.jpg'));
  });
});

describe('the original link', () => {
  it('is the page’s preferred address, without tracking', () => {
    const canonical =
      '<link rel="canonical" href="https://www.made-up.blog/plum-cake/?utm_source=x">';
    expect(one({}, canonical).recipe.sourceUrl).toBe('https://www.made-up.blog/plum-cake/');
    const read = `${URL_}?p=12&fbclid=abc&utm_medium=mail#recipe`;
    expect(originalUrl(read, '')).toBe(`${URL_}?p=12`);
  });
  it('stays on the blog', () => {
    expect(originalUrl(URL_, 'https://other.blog/plum-cake/')).toBe(URL_);
    expect(originalUrl(URL_, 'https://made-up.blog/')).toBe(URL_);
    expect(originalUrl(URL_, 'javascript:alert(1)')).toBe(URL_);
    expect(originalUrl(URL_, 'http://[')).toBe(URL_);
  });
});

describe('what needs a look', () => {
  it('says why', () => {
    expect(one({ name: ' ' }).reasons).toEqual(['no-title']);
    expect(one({ recipeIngredient: [] }).reasons).toEqual(['no-ingredients']);
    expect(one({ recipeInstructions: '' }).reasons).toEqual(['no-steps']);
    expect(one({ recipeIngredient: ['1 egg', { '@type': 'Thing' }] }).reasons).toEqual([
      'unreadable'
    ]);
    expect(one({ recipeInstructions: ['Mix.', { '@type': 'HowToStep' }] }).reasons).toEqual([
      'unreadable'
    ]);
  });
  it('includes anything our reader would change', () => {
    expect(one({ recipeIngredient: ['### flour', '2 eggs'] }).reasons).toEqual(['changed']);
    expect(one({ recipeInstructions: ['### Mix.', 'Bake.'] }).reasons).toEqual(['changed']);
    expect(one({ recipeYield: '8: big: ones' }).reasons).toEqual(['changed']);
    expect(one({ recipeInstructions: ['a'.repeat(10_000)] }).reasons).toEqual(['changed']);
  });
  it('compares the times, servings and link too', () => {
    const { recipe, content } = one();
    expect(readsBack(recipe, content)).toBe(true);
    for (const change of [
      { preptime: '1 min' },
      { cooktime: '1 min' },
      { servings: '1' },
      { sourceUrl: 'https://made-up.blog/other/' },
      { ingredients: ['1 cup flour'] },
      { directions: ['Bake it.', 'Mix it.'] }
    ])
      expect(readsBack({ ...recipe, ...change }, content)).toBe(false);
  });
  it('includes both recipes of a page with two, but not one given twice', () => {
    const two = all([base, { ...base, name: 'Plum jam' }]);
    expect(two.map((r) => r.reasons)).toEqual([['several'], ['several']]);
    expect(all([base, { '@graph': [base] }])).toHaveLength(1);
  });
});

describe('finding the recipe in a page', () => {
  it('looks in the usual places', () => {
    expect(all({ '@graph': [{ '@type': 'WebPage' }, base] })).toHaveLength(1);
    expect(all({ '@type': 'WebPage', mainEntity: base })).toHaveLength(1);
    expect(all({ ...base, '@type': ['Recipe', 'NewsArticle'] })).toHaveLength(1);
    expect(all({ ...base, '@type': 'https://schema.org/Recipe' })).toHaveLength(1);
  });
  it('reads data with a line break inside its text', () => {
    const page = readPage(
      '<script type="application/ld+json">{"@type":"Recipe","name":"Plum\ncake"}</script>'
    );
    expect(page.recipes[0].name).toBe('Plum cake');
  });
  it('doesn’t take a list of links, or a page about food, for a recipe', () => {
    const links = { '@type': 'ItemList', itemListElement: [{ '@type': 'ListItem', item: base }] };
    expect(all(links)).toEqual([]);
    expect(readPage('<p>Flour and eggs</p>')).toMatchObject({ recipes: [], unreadable: false });
  });
  it('says when there’s a recipe it can’t read', () => {
    for (const broken of [
      '<script type="application/ld+json">{"@type":"Recipe","name":}</script>',
      '<div itemscope itemtype="https://schema.org/Recipe"></div>'
    ])
      expect(readPage(broken)).toMatchObject({ recipes: [], unreadable: true });
  });
});
