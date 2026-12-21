import { describe, expect, it } from 'vitest';
import { sameVideoFormat } from './sameVideoFormat';

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
// Chrome 159, 720x1280: its first recording, and every later one.
const FIRST = '0142001fffe1000f2742001fab301681434d404040408001000428ce3c80';
const LATER = '0142001fffe1000f2742001fab301681434dc04340408001000428ce3c80';
// Safari on iOS 27.2, the same size.
const SAFARI = '0142e01fffe100142742e01fa918168143602d4080808c2b5ef7c04001000428de09c8';

describe('can shots share one H.264 header', () => {
  it('yes when only the colour labels differ', () => {
    expect(sameVideoFormat(bytes(FIRST), bytes(LATER))).toBe(true);
    expect(sameVideoFormat(bytes(SAFARI), bytes(SAFARI))).toBe(true);
  });
  it('no when the picture itself would decode differently', () => {
    expect(sameVideoFormat(bytes(FIRST), bytes(SAFARI))).toBe(false);
    // Another level, another size, another PPS.
    expect(sameVideoFormat(bytes(FIRST), bytes(FIRST.replace('42001fab', '420028ab')))).toBe(false);
    expect(sameVideoFormat(bytes(FIRST), bytes(FIRST.replace('301681', '301481')))).toBe(false);
    expect(sameVideoFormat(bytes(FIRST), bytes(FIRST.replace('3c80', '3c81')))).toBe(false);
  });
  it('no when it cannot tell', () => {
    expect(sameVideoFormat(bytes(FIRST), undefined)).toBe(false);
    expect(sameVideoFormat(bytes(FIRST), bytes(FIRST.slice(0, 24)))).toBe(false);
  });
});
