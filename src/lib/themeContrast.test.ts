import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { EXPLORE_STYLES } from './themeStyles';

/**
 * Global WCAG contrast audit for the explore color themes. Every style in
 * EXPLORE_STYLES is checked in every color mode it supports: body text on
 * every surface at 4.5:1, accent/link text and filled-action labels at
 * 4.5:1, status and single-glyph icon roles at 3:1, and the alpha-token
 * fills (accent-gray hovers/pills) composited over the page before both
 * checks. Root cause this audit came from: cast-iron's zap bolt idles on
 * `--color-caption` while its wrapper hover fill was a hardcoded light
 * amber — icon on fill ≈ 1:1, invisible.
 */
const palettes = postcss.parse(
  readFileSync(fileURLToPath(new URL('./themes/palettes.css', import.meta.url)), 'utf8')
);

const matchedThemeSelectors = new Set<string>();

function palette(style: string, dark: boolean): Record<string, string> {
  const values: Record<string, string> = {};
  const selectors = new Set([
    'html:root',
    ...(dark ? ['html:root.dark'] : []),
    `html:root[data-explore-theme='${style}']`,
    ...(!dark ? [`html:root:not(.dark)[data-explore-theme='${style}']`] : []),
    ...(dark ? [`html:root.dark[data-explore-theme='${style}']`] : [])
  ]);
  for (const node of palettes.nodes) {
    if (node.type !== 'rule') continue;
    if (node.selector.includes('data-explore-theme')) {
      for (const part of node.selector.split(',')) matchedThemeSelectors.add(part.trim());
    }
    if (!node.selector.split(',').some((selector) => selectors.has(selector.trim()))) continue;
    node.walkDecls((decl) => {
      values[decl.prop] = decl.value;
    });
  }
  return values;
}

type Rgba = { r: number; g: number; b: number; a: number };

function rgba(value: string): Rgba {
  if (value === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const hex = value.match(/^#([0-9a-f]{6,8})$/i);
  if (hex) {
    const digits = hex[1];
    const channel = (i: number) => parseInt(digits.slice(i, i + 2), 16) / 255;
    return { r: channel(0), g: channel(2), b: channel(4), a: digits.length === 8 ? channel(6) : 1 };
  }
  const mix = (lead: string, weight: string, other: string): Rgba => {
    const w = Number(weight) / 100;
    const base = rgba(lead.trim());
    const rest = rgba(other.trim());
    // css-color-4 interpolates in premultiplied space; store the result
    // un-premultiplied so over() applies the alpha exactly once.
    const pa = base.a * w + rest.a * (1 - w);
    if (pa === 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (base.r * base.a * w + rest.r * rest.a * (1 - w)) / pa,
      g: (base.g * base.a * w + rest.g * rest.a * (1 - w)) / pa,
      b: (base.b * base.a * w + rest.b * rest.a * (1 - w)) / pa,
      a: pa
    };
  };
  const mixArgs = value.match(
    /^color-mix\(in srgb, (#(?:[0-9a-f]{6,8})|transparent) ([\d.]+)%(?:, (#(?:[0-9a-f]{6,8})|transparent))?\)$/i
  );
  if (mixArgs) {
    const [, lead, weight, other] = mixArgs;
    if (other === undefined) throw new Error(`color-mix needs a second color: ${value}`);
    return mix(lead, weight, other);
  }
  // Nested mixes: color-mix over a color-mix backdrop (original dark bg).
  // The lazy lead stops at the first " N%" so a mix-of-mix backdrop stays
  // intact in the remainder.
  const nested = value.match(/^color-mix\(in srgb, (.+?) (\d+(?:\.\d+)?)%, (.+)\)$/i);
  if (nested) {
    const [, lead, weight, other] = nested;
    return mix(lead, weight, other);
  }
  throw new Error(`Unsupported audit color: ${value}`);
}

function resolve(value: string, values: Record<string, string>): string {
  return value.replace(/var\((--[\w-]+)[^)]*\)/g, (_, name) => {
    const resolved = values[name];
    if (resolved === undefined) throw new Error(`Unresolved token ${name} in audit palette`);
    return resolve(resolved, values);
  });
}

/** Flatten alpha over a backdrop so invisible-on-paper colors are measured as painted. */
function over(fg: Rgba, backdrop: Rgba): Rgba {
  return {
    r: fg.r * fg.a + backdrop.r * backdrop.a * (1 - fg.a),
    g: fg.g * fg.a + backdrop.g * backdrop.a * (1 - fg.a),
    b: fg.b * fg.a + backdrop.b * backdrop.a * (1 - fg.a),
    a: 1
  };
}

function luminance({ r, g, b }: Rgba): number {
  const [lr, lg, lb] = [r, g, b].map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function contrast(fg: Rgba, bg: Rgba): number {
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The composer's own names for these colors (scoped under data-theme="zapcooking"). */
const composerTheme: Record<string, string> = {};
postcss
  .parse(readFileSync(fileURLToPath(new URL('./vendor/sidecar/zapcooking-theme.css', import.meta.url)), 'utf8'))
  .walkDecls((decl) => {
    // Without the fallbacks, for resolve(): every color here has to be the palette's.
    let value = decl.value;
    for (let was = ''; was !== value; ) {
      was = value;
      value = value.replace(/(var\(--[\w-]+), ?(?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, '$1)');
    }
    if (decl.prop.startsWith('--')) composerTheme[decl.prop] = value;
  });

/** One rule's colors, as the component paints them. */
function ruleColors(file: string, selector: string): Record<string, string> {
  const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
  const colors: Record<string, string> = {};
  postcss.parse(source.match(/<style>([^]*)<\/style>/)![1]).walkRules(selector, (rule) => {
    rule.walkDecls((decl) => void (colors[decl.prop] = decl.value));
  });
  return colors;
}
const opBadge = ruleColors('../components/comments/ThreadRow.svelte', '.op-badge');

describe('composer contrast', () => {
  for (const style of EXPLORE_STYLES)
    for (const mode of style.modes)
      it(`${style.value} ${mode}`, () => {
        const values = { ...palette(style.value, mode === 'dark'), ...composerTheme };
        const token = (name: string) => rgba(resolve(`var(--${name})`, values));
        const card = token('bg-2');
        const tint = (name: string, weight: number) => over({ ...token(name), a: weight }, card);
        const check = (what: string, ink: Rgba, on: Rgba, least = 4.5) =>
          expect(contrast(over(ink, on), on), what).toBeGreaterThanOrEqual(least);
        check('a count on its badge', token('badge-ink'), token('badge-bg'));
        // Fields, and the tabs not chosen, which are as quiet as a placeholder.
        for (const field of ['bg', 'bg-2', 'input-bg']) check(`placeholder on ${field}`, token('placeholder'), token(field));
        check('accent text on its own tint', token('accent-ink'), tint('accent', 0.14));
        check('text on a warning', token('text'), tint('warn', 0.1));
        check('warning text', token('warn-ink'), card);
        check('error text', token('red'), card);
        for (const around of ['bg', 'bg-2']) check(`focus outline on ${around}`, token('focus'), token(around), 3);
      });
});

describe('theme palette contrast', () => {
  // Every theme rule in palettes.css must be covered by the selector shapes
  // palette() matches — a rule written with quotes or :is() would otherwise
  // be skipped and its theme measured against root defaults.
  it('palette() covers every data-explore-theme rule in palettes.css', () => {
    const expected = new Set([
      'html:root:not([data-explore-theme])',
      'html:root.dark:not([data-explore-theme])'
    ]);
    for (const style of EXPLORE_STYLES)
      for (const dark of style.modes) {
        expected.add(`html:root[data-explore-theme='${style.value}']`);
        expected.add(
          dark === 'dark'
            ? `html:root.dark[data-explore-theme='${style.value}']`
            : `html:root:not(.dark)[data-explore-theme='${style.value}']`
        );
      }
    // walk every style so matchedThemeSelectors is fully populated
    for (const style of EXPLORE_STYLES) {
      palette(style.value, false);
      palette(style.value, true);
    }
    const uncovered = [...matchedThemeSelectors].filter((selector) => !expected.has(selector));
    expect(uncovered, 'theme rules palette() never matched').toEqual([]);
  });

  for (const style of EXPLORE_STYLES)
    for (const dark of style.modes) {
      const isDark = dark === 'dark';
      it(`${style.value} ${dark}: body, accent and action text pass 4.5:1 on every surface`, () => {
        const values = palette(style.value, isDark);
        const token = (name: string) => rgba(resolve(`var(--color-${name})`, values));
        for (const surface of ['bg-primary', 'bg-secondary', 'input-bg', 'card-sunken']) {
          const backdrop = token(surface);
          for (const role of ['text-primary', 'text-secondary', 'caption']) {
            expect(contrast(token(role), backdrop), `${role} on ${surface}`).toBeGreaterThanOrEqual(
              4.5
            );
          }
          for (const accent of ['primary', 'auth-link']) {
            expect(
              contrast(token(accent), backdrop),
              `${accent} on ${surface}`
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
        for (const fill of ['action', 'action-hover', 'auth-action', 'auth-action-hover']) {
          expect(
            contrast(token('on-action'), token(fill)),
            `on-action on ${fill}`
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrast(token('hashtag-text'), over(token('hashtag-bg'), token('bg-primary')))
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(token('hashtag-hover-text'), over(token('hashtag-hover-bg'), token('bg-primary')))
        ).toBeGreaterThanOrEqual(4.5);
      });

      it(`${style.value} ${dark}: status colors and the alpha accent-gray fill stay legible`, () => {
        const values = palette(style.value, isDark);
        const token = (name: string) =>
          rgba(resolve(`var(${name === 'zap-orange' ? '--zap-orange' : `--color-${name}`})`, values));
        for (const surface of ['bg-primary', 'bg-secondary']) {
          for (const role of ['success', 'warning', 'info', 'danger', 'zap-orange']) {
            expect(contrast(token(role), token(surface)), `${role} on ${surface}`).toBeGreaterThanOrEqual(
              3
            );
          }
        }
        // These two are also words ("Offline Ready", "Zap Poll"), some on a faint tint of the same hue.
        for (const [role, tint] of [['success', '#22c55e'], ['warning', '#facc15']]) {
          for (const surface of ['bg-primary', 'bg-secondary']) {
            const pill = over({ ...rgba(tint), a: 0.1 }, token(surface));
            expect(contrast(token(role), pill), `${role} words on ${surface}`).toBeGreaterThanOrEqual(4.5);
          }
        }
        // The "OP" badge, on a reply at rest and one under the pointer.
        const painted = (prop: string) => rgba(resolve(opBadge[prop], values));
        for (const surface of ['bg-primary', 'bg-secondary', 'hover-bg']) {
          const badge = over(painted('background-color'), over(token(surface), token('bg-primary')));
          expect(contrast(painted('color'), badge), `OP badge on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
        // White icon on the compose button.
        for (const end of ['create-start', 'create-end']) {
          expect(contrast(token('on-action'), token(end)), `icon on ${end}`).toBeGreaterThanOrEqual(3);
        }
        // accent-gray paints borders and subtle fills; hover-bg is the shared
        // hover/pill fill (the .bg-accent-gray utility maps there). Measure
        // both as painted, over the page, with the inks that sit on them.
        const fill = over(token('accent-gray'), token('bg-primary'));
        for (const role of ['caption', 'text-secondary']) {
          expect(contrast(token(role), fill), `${role} on accent-gray fill`).toBeGreaterThanOrEqual(
            3
          );
        }
        const hoverFill = over(token('hover-bg'), token('bg-primary'));
        for (const role of ['caption', 'text-secondary']) {
          expect(contrast(token(role), hoverFill), `${role} on hover fill`).toBeGreaterThanOrEqual(
            3
          );
        }
        // zapper-pill amounts are primary-ink text on the hover fill.
        expect(contrast(token('text-primary'), hoverFill), `text-primary on hover fill`).toBeGreaterThanOrEqual(
          4.5
        );
      });

      it(`${style.value} ${dark}: Nourish tokens pass WCAG AA on every surface and 10% tinted pill`, () => {
        const values = palette(style.value, isDark);
        const token = (name: string) => rgba(resolve(`var(--color-${name})`, values));
        const nourish = token('nourish');
        const nourishMid = token('nourish-mid');

        for (const surface of ['bg-primary', 'bg-secondary', 'input-bg', 'card-sunken']) {
          const backdrop = token(surface);
          expect(contrast(nourish, backdrop), `nourish on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
        for (const surface of ['bg-primary', 'bg-secondary', 'input-bg']) {
          const backdrop = token(surface);
          const pill = over({ ...nourish, a: 0.1 }, backdrop);
          expect(contrast(nourish, pill), `nourish on 10% pill over ${surface}`).toBeGreaterThanOrEqual(
            4.5
          );
        }
        for (const surface of ['bg-primary', 'bg-secondary', 'input-bg']) {
          const backdrop = token(surface);
          expect(
            contrast(over(nourishMid, backdrop), backdrop),
            `nourish-mid on ${surface}`
          ).toBeGreaterThanOrEqual(3);
        }

        // Profile glow/highlight follow --color-primary across every theme (no legacy purple override).
        expect(token('profile-glow')).toEqual(token('primary'));
        expect(token('profile-highlight')).toEqual(token('primary'));
      });
    }

  it('Nourish fallback media blocks and low-tier tiles stay aligned with Pattern A', () => {
    const css = readFileSync(fileURLToPath(new URL('./themes/palettes.css', import.meta.url)), 'utf8');
    const darkMedia = css.match(/@media screen and \(prefers-color-scheme: dark\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(darkMedia).toContain('--color-nourish: #3ee0a5;');
    expect(darkMedia).toContain('--color-nourish-mid: #2ab887;');
    expect(darkMedia).not.toContain('#c084fc');

    const printMedia = css.match(/@media print\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(printMedia).toContain('--color-nourish: #0b664e;');
    expect(printMedia).toContain('--color-nourish-mid: #108565;');

    const tile = readFileSync(
      fileURLToPath(new URL('../components/nourish/NourishDimensionTile.svelte', import.meta.url)),
      'utf8'
    );
    expect(tile).not.toMatch(/#(22c55e|4ade80|86efac)/i);
    expect(tile).toMatch(/\.tile\.tile-light\.expanded\s*\{[^}]*border-color:\s*var\(--color-caption\)/);
    expect(tile).toMatch(/\.tile-light\s+\.tile-score\s*\{[^}]*color:\s*var\(--color-text-secondary\)/);
  });
});
