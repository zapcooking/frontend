import { describe, expect, it } from 'vitest';
import { contrastGrade, contrastRatio, luminance } from './contrast';

describe('brand contrast', () => {
  it('matches the WCAG endpoints', () => {
    expect(luminance('#000000')).toBe(0);
    expect(luminance('#FFFFFF')).toBeCloseTo(1, 10);
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 10);
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 10);
  });

  it('is symmetric', () => {
    expect(contrastRatio('#BD3C0B', '#FFFFFF')).toBeCloseTo(contrastRatio('#FFFFFF', '#BD3C0B'), 10);
  });

  it('grades the pairings the brand page publishes', () => {
    // White on the app's action color passes AA for body text.
    expect(contrastRatio('#FFFFFF', '#BD3C0B')).toBeCloseTo(5.5, 1);
    expect(contrastGrade(contrastRatio('#FFFFFF', '#BD3C0B'))).toBe('AA');
    // White on Zap Red only works for large text — the page warns against it.
    expect(contrastRatio('#FFFFFF', '#FF0C1C')).toBeCloseTo(3.95, 2);
    expect(contrastGrade(contrastRatio('#FFFFFF', '#FF0C1C'))).toBe('AA large only');
    expect(contrastGrade(contrastRatio('#FFFFFF', '#131827'))).toBe('AAA');
    expect(contrastGrade(1.5)).toBe('Fails');
  });

  it('rejects colors it cannot read', () => {
    expect(() => luminance('red')).toThrow();
  });
});
