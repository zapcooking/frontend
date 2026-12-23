import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function loadMemeify() {
  const src = readFileSync(new URL('../vendor/sidecar/memeify.js', import.meta.url), 'utf8');
  const mod = { exports: {} as Record<string, unknown> };
  const win = {} as Record<string, unknown>;
  runInNewContext(src, {
    module: mod,
    exports: mod.exports,
    window: win,
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    Float32Array,
    DataView,
    ArrayBuffer,
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Set,
    Map,
    JSON,
    Date,
    RegExp,
    Error,
    Promise
  });
  return (win.SidecarMemeify || mod.exports) as Record<string, any>;
}

const memeify = loadMemeify();

describe('Zap Cooking Memeify curated fonts', () => {
  it('exposes the 11 curated kitchen and display typefaces', () => {
    expect(memeify.MEME_FONTS.map((f: { id: string }) => f.id)).toEqual([
      'oswald',
      'manrope',
      'rowdies',
      'comic-neue',
      'syncopate',
      'crafty-girls',
      'croissant-one',
      'homemade-apple',
      'delicious-handrawn',
      'cookie',
      'cutive-mono'
    ]);
  });

  it('falls back to the first curated font when clamping an unknown font id', () => {
    const box = memeify.clampBox({ text: 'Dinner time', font: 'playfair' });
    expect(box.font).toBe('oswald');
    const kitchenBox = memeify.clampBox({ text: 'Fresh bread', font: 'croissant-one' });
    expect(kitchenBox.font).toBe('croissant-one');
  });
});

describe('Zap Cooking Memeify photo adjustments', () => {
  it('normalizes adjust state, dropping defaults and clamping bounds', () => {
    expect(memeify.normalizeAdjust(null)).toBeNull();
    expect(
      memeify.normalizeAdjust({
        brightness: 0,
        contrast: 0,
        saturation: 0,
        warmth: 0,
        vignette: 0,
        sharpness: 0,
        sepia: false,
        invert: false
      })
    ).toBeNull();
    expect(memeify.hasAdjustEdits({ brightness: 0 })).toBe(false);

    expect(
      memeify.normalizeAdjust({
        brightness: 150,
        contrast: -120,
        saturation: 35.4,
        warmth: -12.6,
        vignette: -10,
        sharpness: 140,
        sepia: true,
        invert: true
      })
    ).toEqual({
      brightness: 100,
      contrast: -100,
      saturation: 35,
      warmth: -13,
      sharpness: 100,
      sepia: 'classic',
      invert: true
    });
    expect(memeify.normalizeAdjust({ vignette: 42, sharpness: 30 })).toEqual({ vignette: 42, sharpness: 30 });
    expect(memeify.hasAdjustEdits({ contrast: 15 })).toBe(true);
    expect(memeify.hasAdjustEdits({ sepia: true })).toBe(true);
    expect(memeify.hasAdjustEdits({ invert: true })).toBe(true);
    expect(memeify.hasAdjustEdits({ sharpness: 25 })).toBe(true);
  });

  it('round-trips adjust through serializeMemeState, deserializeState, hasMemeEdits, and hasUnsavedChanges', () => {
    const state = memeify.serializeMemeState([], {
      adjust: {
        brightness: 12,
        contrast: 20,
        saturation: 15,
        warmth: 10,
        vignette: 25,
        sharpness: 40,
        sepia: 'warm',
        sepiaAmount: 65,
        invert: true
      }
    });
    expect(state.adjust).toEqual({
      brightness: 12,
      contrast: 20,
      saturation: 15,
      warmth: 10,
      vignette: 25,
      sharpness: 40,
      sepia: 'warm',
      sepiaAmount: 65,
      invert: true
    });
    expect(memeify.hasMemeEdits(state)).toBe(true);
    expect(memeify.deserializeState(state).adjust).toEqual(state.adjust);

    const baseline = memeify.serializeMemeState([], {});
    expect(memeify.hasUnsavedChanges(state, baseline)).toBe(true);
    expect(memeify.hasUnsavedChanges(state, state)).toBe(false);
  });

  it('applies brightness, contrast, saturation, warmth, and vignette while preserving alpha', () => {
    // Identity when no edits
    const idBuf = new Uint8ClampedArray([100, 150, 200, 255, 40, 80, 120, 0]);
    memeify.applyAdjustFilter(idBuf, 2, 1, null);
    expect(Array.from(idBuf)).toEqual([100, 150, 200, 255, 40, 80, 120, 0]);

    // Saturation -100 converts color to neutral grayscale, transparent pixel untouched
    const bw = new Uint8ClampedArray([220, 80, 40, 255, 220, 80, 40, 0]);
    memeify.applyAdjustFilter(bw, 2, 1, { saturation: -100 });
    expect(bw[0]).toBe(bw[1]);
    expect(bw[1]).toBe(bw[2]);
    expect(bw[3]).toBe(255);
    expect(Array.from(bw.slice(4))).toEqual([220, 80, 40, 0]);

    // Positive saturation increases channel spread
    const vivid = new Uint8ClampedArray([180, 110, 90, 255]);
    memeify.applyAdjustFilter(vivid, 1, 1, { saturation: 50 });
    expect(vivid[0] - vivid[2]).toBeGreaterThan(180 - 90);

    // Brightness lifts midtones, contrast expands away from 128
    const bright = new Uint8ClampedArray([100, 100, 100, 255]);
    memeify.applyAdjustFilter(bright, 1, 1, { brightness: 40 });
    expect(bright[0]).toBeGreaterThan(100);

    const contrast = new Uint8ClampedArray([80, 80, 80, 255, 180, 180, 180, 255]);
    memeify.applyAdjustFilter(contrast, 2, 1, { contrast: 50 });
    expect(contrast[0]).toBeLessThan(80);
    expect(contrast[4]).toBeGreaterThan(180);

    // Warmth warms midtones (+R, -B) while leaving pure white and pure black neutral
    const warm = new Uint8ClampedArray([128, 128, 128, 255, 255, 255, 255, 255, 0, 0, 0, 255]);
    memeify.applyAdjustFilter(warm, 3, 1, { warmth: 80 });
    expect(warm[0]).toBeGreaterThan(128);
    expect(warm[2]).toBeLessThan(128);
    expect(Array.from(warm.slice(4, 8))).toEqual([255, 255, 255, 255]);
    expect(Array.from(warm.slice(8, 12))).toEqual([0, 0, 0, 255]);

    // Vignette darkens corners more than center on a 5x5 uniform gray image
    const vig = new Uint8ClampedArray(5 * 5 * 4);
    for (let i = 0; i < vig.length; i += 4) {
      vig[i] = 200;
      vig[i + 1] = 200;
      vig[i + 2] = 200;
      vig[i + 3] = 255;
    }
    memeify.applyAdjustFilter(vig, 5, 5, { vignette: 100 });
    const corner = vig[0];
    const center = vig[(2 * 5 + 2) * 4];
    expect(center).toBe(200);
    expect(corner).toBeLessThan(center);
  });

  it('applies classic sepia, invert, and 3x3 unsharp-mask sharpness safely', () => {
    // Classic sepia maps mid-gray to warm brown (R > G > B) and preserves alpha
    const sep = new Uint8ClampedArray([128, 128, 128, 255, 128, 128, 128, 0]);
    memeify.applyAdjustFilter(sep, 2, 1, { sepia: true });
    expect(sep[0]).toBeGreaterThan(sep[1]);
    expect(sep[1]).toBeGreaterThan(sep[2]);
    expect(sep[3]).toBe(255);
    expect(Array.from(sep.slice(4))).toEqual([128, 128, 128, 0]);

    // Invert flips RGB channels around 255 while keeping alpha untouched
    const inv = new Uint8ClampedArray([20, 100, 240, 255, 20, 100, 240, 0]);
    memeify.applyAdjustFilter(inv, 2, 1, { invert: true });
    expect(Array.from(inv.slice(0, 4))).toEqual([235, 155, 15, 255]);
    expect(Array.from(inv.slice(4))).toEqual([20, 100, 240, 0]);

    // Vignette still darkens corners when combined with invert (never brightens corners)
    const invVig = new Uint8ClampedArray(5 * 5 * 4);
    for (let i = 0; i < invVig.length; i += 4) {
      invVig[i] = 55;
      invVig[i + 1] = 55;
      invVig[i + 2] = 55;
      invVig[i + 3] = 255;
    }
    memeify.applyAdjustFilter(invVig, 5, 5, { invert: true, vignette: 100 });
    expect(invVig[0]).toBeLessThan(invVig[(2 * 5 + 2) * 4]);

    // Sharpness enhances local edge contrast on a 5x5 grid with a bright center pixel
    const sharp = new Uint8ClampedArray(5 * 5 * 4);
    for (let i = 0; i < sharp.length; i += 4) {
      sharp[i] = 100;
      sharp[i + 1] = 100;
      sharp[i + 2] = 100;
      sharp[i + 3] = 255;
    }
    const c = (2 * 5 + 2) * 4;
    sharp[c] = 160;
    sharp[c + 1] = 160;
    sharp[c + 2] = 160;
    memeify.applyAdjustFilter(sharp, 5, 5, { sharpness: 80 });
    expect(sharp[c]).toBeGreaterThan(160);
    // Neighbor right next to bright center dips slightly for edge acutance
    expect(sharp[(2 * 5 + 1) * 4]).toBeLessThan(100);

    // Sharpness does not bleed transparent neighbor RGB (0,0,0,0) into opaque pixels
    const edge = new Uint8ClampedArray(3 * 3 * 4);
    for (let i = 0; i < edge.length; i += 4) {
      edge[i] = 0;
      edge[i + 1] = 0;
      edge[i + 2] = 0;
      edge[i + 3] = 0;
    }
    const mid = (1 * 3 + 1) * 4;
    edge[mid] = 180;
    edge[mid + 1] = 180;
    edge[mid + 2] = 180;
    edge[mid + 3] = 255;
    memeify.applyAdjustFilter(edge, 3, 3, { sharpness: 100 });
    expect(Array.from(edge.slice(mid, mid + 4))).toEqual([180, 180, 180, 255]);
  });

  it('supports Sidecar sepia tone variants and strength blending', () => {
    expect(memeify.SEPIA_TONES.map((t: { id: string }) => t.id)).toEqual([
      'classic',
      'warm',
      'faded',
      'deep'
    ]);
    // sepiaAmount is omitted at 100 and dropped when sepia is absent
    expect(memeify.normalizeAdjust({ sepia: 'faded', sepiaAmount: 100 })).toEqual({ sepia: 'faded' });
    expect(memeify.normalizeAdjust({ sepia: 'deep', sepiaAmount: 45 })).toEqual({ sepia: 'deep', sepiaAmount: 45 });
    expect(memeify.normalizeAdjust({ sepiaAmount: 50 })).toBeNull();

    // Distinct darkroom grades produce distinct midtone / shadow tones
    const classic = new Uint8ClampedArray([128, 128, 128, 255]);
    const amber = new Uint8ClampedArray([128, 128, 128, 255]);
    const faded = new Uint8ClampedArray([20, 20, 20, 255]);
    const espresso = new Uint8ClampedArray([20, 20, 20, 255]);
    memeify.applyAdjustFilter(classic, 1, 1, { sepia: 'classic' });
    memeify.applyAdjustFilter(amber, 1, 1, { sepia: 'warm' });
    memeify.applyAdjustFilter(faded, 1, 1, { sepia: 'faded' });
    memeify.applyAdjustFilter(espresso, 1, 1, { sepia: 'deep' });
    expect(amber[0]).toBeGreaterThan(classic[0]);
    expect(faded[0]).toBeGreaterThan(espresso[0]);

    // Partial strength blends between original color and sepia curve; 0% leaves pixels untouched
    const orig = new Uint8ClampedArray([60, 140, 220, 255]);
    const full = new Uint8ClampedArray(orig);
    const half = new Uint8ClampedArray(orig);
    const zero = new Uint8ClampedArray(orig);
    memeify.applyAdjustFilter(full, 1, 1, { sepia: 'classic', sepiaAmount: 100 });
    memeify.applyAdjustFilter(half, 1, 1, { sepia: 'classic', sepiaAmount: 50 });
    memeify.applyAdjustFilter(zero, 1, 1, { sepia: 'classic', sepiaAmount: 0 });
    expect(Array.from(zero)).toEqual(Array.from(orig));
    expect(half[2]).toBeGreaterThan(full[2]);
    expect(half[2]).toBeLessThan(orig[2]);
  });

  it('exposes explicit close() disposal helper for programmatic teardown (#14)', () => {
    expect(typeof memeify.close).toBe('function');
    expect(() => memeify.close()).not.toThrow();
  });
});
