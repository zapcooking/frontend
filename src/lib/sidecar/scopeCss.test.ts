import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { isScrollbarStyling, scopeStylesheet, topLevelStatements } from './scopeCss';

/** The composer's own CSS, as the string mount.ts injects (found by the
 *  TypeScript parser, so it is exactly what runs). */
function monoCss(): string {
  const src = readFileSync(new URL('./mount.ts', import.meta.url), 'utf8');
  const file = ts.createSourceFile('mount.ts', src, ts.ScriptTarget.Latest, true);
  let found = '';
  const visit = (node: ts.Node) => {
    if (
      !found &&
      (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) &&
      node.getText(file).includes('.mono-drafts + .mono-close')
    ) {
      found = node.getText(file);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const sidecarCss = readFileSync(
  new URL('../vendor/sidecar/sidecar-styles.css', import.meta.url),
  'utf8'
);
const memeFontsCss = readFileSync(
  new URL('../vendor/sidecar/meme-fonts.css', import.meta.url),
  'utf8'
);

describe('scopeStylesheet', () => {
  it('fences rules and media queries inside @scope and turns :root into :scope', () => {
    const out = scopeStylesheet(
      ':root { --a: 1; }\n* { box-sizing: border-box; }\n@media (max-width: 10px) { .x { color: red; } }',
      '.mono-root'
    );
    const body = out.slice(out.indexOf('@scope (.mono-root) {'));
    expect(body).toContain(':scope { --a: 1; }');
    expect(body).toContain('* { box-sizing: border-box; }');
    expect(body).toContain('@media (max-width: 10px) { .x { color: red; } }');
    expect(out).not.toContain(':root');
  });

  it('hoists keyframes and font-face out of the scope block', () => {
    const out = scopeStylesheet(
      '@keyframes spin { from { opacity: 0; } to { opacity: 1; } }\n.a { animation: spin 1s; }',
      '.s'
    );
    expect(out.indexOf('@keyframes spin')).toBeLessThan(out.indexOf('@scope (.s)'));
    expect(out.slice(out.indexOf('@scope'))).not.toContain('@keyframes');
  });

  it('is not fooled by braces in strings or comments', () => {
    const stmts = topLevelStatements('/* { */ .a::before { content: "}"; } .b { color: red; }');
    expect(stmts).toEqual(['.a::before { content: "}"; }', '.b { color: red; }']);
  });

  it('keeps every rule of the real Sidecar stylesheet, balanced', () => {
    const out = scopeStylesheet(sidecarCss, '.mono-root');
    const opens = (out.match(/{/g) || []).length;
    const closes = (out.match(/}/g) || []).length;
    expect(opens).toBe(closes);
    const keyframes = (sidecarCss.match(/@keyframes\s/g) || []).length;
    const head = out.slice(0, out.indexOf('@scope (.mono-root)'));
    expect((head.match(/@keyframes\s/g) || []).length).toBe(keyframes);
    expect(out).not.toMatch(/:root\b/);
    // The compose rules the monocomposer depends on survived the move.
    expect(out).toContain('.compose-modes');
    expect(out).toContain('.poll-editor');
  });

  it('drops Sidecar\'s scrollbar styling and nothing else', () => {
    const full = scopeStylesheet(sidecarCss, '.mono-root');
    const out = scopeStylesheet(sidecarCss, '.mono-root', isScrollbarStyling);
    expect(full).toMatch(/::-webkit-scrollbar/);
    expect(out).not.toMatch(/::-webkit-scrollbar/);
    expect(out).not.toMatch(/scrollbar-color/);
    // Only the scrollbar rules went: everything else survives.
    const dropped = topLevelStatements(sidecarCss).filter(isScrollbarStyling);
    expect(dropped.length).toBe(6);
    expect(out).toContain('.compose-modes');
  });

  it('hoists all meme-fonts.css @font-face rules out of @scope (.mono-root, .meme-overlay) and keeps Memeify rules', () => {
    const out = scopeStylesheet(
      memeFontsCss + '\n' + sidecarCss,
      '.mono-root, .meme-overlay',
      isScrollbarStyling
    );
    const scopeIdx = out.indexOf('@scope (.mono-root, .meme-overlay) {');
    expect(scopeIdx).toBeGreaterThan(0);
    const head = out.slice(0, scopeIdx);
    const body = out.slice(scopeIdx);
    const fontFaces = (memeFontsCss.match(/@font-face\b/g) || []).length;
    expect(fontFaces).toBe(17);
    expect((head.match(/@font-face\b/g) || []).length).toBe(fontFaces);
    expect(body).not.toContain('@font-face');
    expect(body).toContain('.modal-overlay.meme-overlay');
    expect(body).toContain('.modal.meme-modal');
    expect(body).toContain('.compose-thumb-meme');

    // Every bundled font referenced by meme-fonts.css exists under static/fonts/meme/.
    const urls = [...memeFontsCss.matchAll(/url\('\/fonts\/meme\/([^']+)'\)/g)].map((m) => m[1]);
    expect(urls.length).toBe(fontFaces);
    for (const file of urls) {
      const target = new URL(`../../../static/fonts/meme/${file}`, import.meta.url);
      expect(existsSync(target), `missing font file: static/fonts/meme/${file}`).toBe(true);
    }
  });

  it('targets the .meme-overlay @scope root itself for fixed positioning and Zap Cooking theme tokens', () => {
    const themeCss = readFileSync(
      new URL('../vendor/sidecar/zapcooking-theme.css', import.meta.url),
      'utf8'
    );
    // Inside @scope (.mono-root, .meme-overlay), plain selectors only match
    // descendants of the scope root — the root itself needs :scope.
    expect(themeCss).toMatch(/:scope\.meme-overlay\b/);
    // Read as TypeScript, not as text: the rule must be inside the CSS
    // string the composer injects. A backtick in a comment once ended that
    // string early, so the rule sat in the file but never reached the page.
    expect(monoCss()).toMatch(
      /:scope\.modal-overlay\.meme-overlay\s*\{[^}]*position:\s*fixed[^}]*inset:\s*0[^}]*z-index:\s*10000/s
    );
  });

  it('mount.ts parses cleanly, and the composer CSS string runs to its end', () => {
    const src = readFileSync(new URL('./mount.ts', import.meta.url), 'utf8');
    const out = ts.transpileModule(src, { reportDiagnostics: true, fileName: 'mount.ts' });
    expect((out.diagnostics || []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
    // The last rules of the block are in the string, not stranded after it.
    expect(monoCss()).toMatch(/@media \(max-width: 520px\)[^]*:scope\.meme-overlay \.meme-modal \.meme-foot/);
  });
});
