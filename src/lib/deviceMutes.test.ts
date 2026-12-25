import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readDeviceMutes, setDeviceMute } from './deviceMutes';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

let storage: Map<string, string>;
let full: boolean;

beforeEach(() => {
  storage = new Map();
  full = false;
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full) throw new Error('QuotaExceededError');
      storage.set(k, v);
    },
    removeItem: (k: string) => storage.delete(k)
  });
});

describe('people muted on this device', () => {
  it('are kept per account', () => {
    setDeviceMute(A, 'x', true);
    setDeviceMute(A, 'x', true);
    setDeviceMute(B, 'y', true);
    expect(readDeviceMutes(A)).toEqual(['x']);
    setDeviceMute(B, 'x', false);
    setDeviceMute(B, 'y', false);
    expect(readDeviceMutes(A)).toEqual(['x']);
    expect(readDeviceMutes(B)).toEqual([]);
  });

  it('nobody signed in has none, and does not take the shared list', () => {
    storage.set('mutedUsers', '["x"]');
    setDeviceMute('', 'y', true);
    expect(readDeviceMutes('')).toEqual([]);
    expect(readDeviceMutes(A)).toEqual(['x']);
  });
});

describe('the list every account used to share', () => {
  it('goes to the first account, next to its own', () => {
    setDeviceMute(A, 'mine', true);
    storage.set('mutedUsers', '["x","mine"]');
    expect(readDeviceMutes(A)).toEqual(['mine', 'x']);
    expect(readDeviceMutes(B)).toEqual([]);
    expect(readDeviceMutes(A)).toEqual(['mine', 'x']);
  });

  it('can be unmuted from straight away', () => {
    storage.set('mutedUsers', '["x","y"]');
    setDeviceMute(A, 'x', false);
    expect(readDeviceMutes(A)).toEqual(['y']);
  });

  it('is not lost when storage is full', () => {
    storage.set('mutedUsers', '["x"]');
    full = true;
    expect(readDeviceMutes(A)).toEqual(['x']);
    full = false;
    expect(readDeviceMutes(A)).toEqual(['x']);
    expect(readDeviceMutes(B)).toEqual([]);
  });

  it('is ignored when it is unreadable', () => {
    storage.set('mutedUsers', '{not json');
    expect(readDeviceMutes(A)).toEqual([]);
    storage.set('mutedUsers', '{"a":1}');
    expect(readDeviceMutes(A)).toEqual([]);
  });
});
