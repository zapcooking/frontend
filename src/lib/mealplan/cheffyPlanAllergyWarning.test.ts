/**
 * "Ingredients to avoid" matches only the words typed, so the form must not
 * suggest an allergen as an example, and must always show the allergy warning.
 *
 * No Svelte component-test harness in this repo (see vitest.config.ts), so
 * this is a source scan, like cheffyLauncherRelocation.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const src = readFileSync('src/components/planner/CheffyPlanModal.svelte', 'utf8');
const input = src.match(/<input[^>]*bind:value=\{excludeText\}[^>]*>/)?.[0] ?? '';

describe('Plan with Cheffy: Ingredients to avoid', () => {
  it('gives examples that are not common allergens', () => {
    expect(input).toContain('placeholder="e.g. mushrooms, olives"');
  });

  it('shows the warning right below the field, whatever has been typed', () => {
    const below = src.slice(src.indexOf(input) + input.length);
    // Only closing tags, a comment and the warning itself: no {#if} in between.
    expect(below).toMatch(
      /^\s*<\/label>\s*(<!--.*?-->\s*)?<p id="cheffy-plan-allergy-warning"[^>]*>\s*Cheffy can miss things\. If you have an allergy, check every recipe yourself\.\s*<\/p>/
    );
  });

  it('links the warning to the field for screen readers', () => {
    expect(input).toContain('aria-describedby="cheffy-plan-allergy-warning"');
  });
});
