// Reads the recipes of a blog whose owner agreed, and saves them on this computer as our
// recipes. It's run by hand. Nothing is signed, published or sent anywhere.
//
//   node scripts/blog-reader/read.mjs https://blog.example --owner-agreed --out ~/blogs/example.json
//
// This repository is public, so the result can't be saved inside it.
//
// Then, once the blog is connected to the cook's account:
//   1. Load the file at zap.cooking/admin/blog-lists. Only titles, photo and page addresses and
//      dates are sent.
//   2. Delete the file as soon as that page says the list is saved. It has the full recipes in it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { readBlog } from './reader.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'owner-agreed': { type: 'boolean' }, out: { type: 'string' } }
});
const stop = (why) => {
  console.error(why);
  process.exit(1);
};
const [address] = positionals;
if (!address || !URL.canParse(address) || !/^https?:$/.test(new URL(address).protocol))
  stop('Give the blog’s address, such as https://blog.example');
if (!values['owner-agreed'])
  stop('Only read a blog whose owner agreed. If they did, add --owner-agreed.');
if (!values.out) stop('Say where to save the result with --out, outside this repository.');
const root = join(import.meta.dirname, '../..');
const out = resolve(values.out);
if (!relative(root, out).startsWith('..'))
  stop('This repository is public. Save it somewhere else.');

// The website's own code, so the result is what the website would read.
const vite = await createServer({ root, logLevel: 'error', server: { middlewareMode: true } });
try {
  const { importPage, readPage } = await vite.ssrLoadModule('/src/lib/blogImport/blogRecipe.ts');
  const result = await readBlog({
    home: new URL('/', address).href,
    use(text, { url, date }) {
      const page = readPage(text);
      const recipes = importPage(page, url, { sitemapDate: date });
      if (recipes.length) return { state: 'read', recipes };
      return page.unreadable
        ? { state: "couldn't read", why: 'the recipe isn’t in a form we know' }
        : { state: 'not a recipe' };
    },
    log: ({ state, url, why }) => console.log(`${state}${why ? ` (${why})` : ''}: ${url}`)
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
  const recipes = result.pages.flatMap((p) => p.recipes ?? []);
  const ready = recipes.filter((r) => !r.reasons.length).length;
  console.log(
    `\n${result.pages.length} of ${result.found} pages. ${ready} recipes ready, ${recipes.length - ready} need a look.` +
      (result.stopped ? ` Stopped early: ${result.stopped}.` : '') +
      `\nThis file has full recipes in it. Delete it once the list is loaded: ${out}`
  );
} finally {
  await vite.close();
}
