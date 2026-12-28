/** The examples all three apps share. Android and iPhone run the same file. */
import { describe, expect, it } from 'vitest';
import vectors from '../../test/fixtures/cooking-sync.vectors.json';
import { newState, openRecord, type Clock, type RecordRead, type SyncState } from './device';
import {
  byteLength,
  canonical,
  COOKING_SYNC_MAX_BYTES,
  parseRecord,
  serializeRecord
} from './record';

type Json = any;
const json = (text: string) => JSON.parse(text);
const asText = (content: Json) => (typeof content === 'string' ? content : JSON.stringify(content));

function toRead(read: Json): RecordRead {
  if (!read) return { status: 'none' };
  const { createdAt } = read;
  const parsed = parseRecord(asText(read.content), createdAt);
  return parsed.status === 'unreadable'
    ? { status: 'unreadable', createdAt }
    : { status: parsed.status, createdAt, record: parsed.record };
}

describe('canonical', () => {
  for (const { name, value, text, bytes } of vectors.canonical as Json[]) {
    it(name, () => {
      expect(canonical(value)).toBe(text);
      expect(byteLength(text)).toBe(bytes);
    });
  }
});

describe('parse', () => {
  for (const { name, createdAt, content, status, expect: kept } of vectors.parse as Json[]) {
    it(name, () => {
      const parsed = parseRecord(asText(content), createdAt);
      expect(parsed.status).toBe(status);
      if (kept && parsed.status !== 'unreadable') {
        expect(json(serializeRecord(parsed.record))).toEqual(kept);
      }
    });
  }
});

describe('open', () => {
  for (const { name, state, read, clock, expect: want } of vectors.open as Json[]) {
    it(name, () => {
      const start: SyncState = { ...newState(), ...state };
      const before = JSON.stringify(start);
      const opened = openRecord(start, toRead(read), clock as Clock, () => 'full');
      expect(JSON.stringify(start)).toBe(before);
      const { save, fields, favorites, autoMemory, mode, ...rest } = want;
      if (mode) expect(opened.state.mode).toBe(mode);
      if (fields) expect(opened.state.fields).toEqual(fields);
      if (favorites) expect(opened.state.favorites).toEqual(favorites);
      if (autoMemory) expect(opened.state.autoMemory).toEqual(autoMemory);
      for (const [key, value] of Object.entries(rest)) {
        expect([key, opened[key as keyof typeof opened]]).toEqual([key, value]);
      }
      if (!save) return expect(opened.save).toBeNull();
      expect(opened.save).not.toBeNull();
      expect({
        createdAt: opened.save!.createdAt,
        idsOnly: opened.save!.idsOnly,
        content: json(serializeRecord(opened.save!.record))
      }).toEqual({ idsOnly: false, ...save });
    });
  }
});

describe('limit', () => {
  const { cases } = vectors.limit;
  for (const { favorites, markers, dLength, fit, bytes } of cases) {
    it(`${favorites} favorites and ${markers} markers`, () => {
      const address = (p: string, i: number) =>
        `30023:${'ab'.repeat(32)}:${p}${String(i).padStart(dLength - 1, '0')}`;
      const saved = 1799990000;
      const old = Object.fromEntries(
        Array.from({ length: markers }, (_, i) => [
          address('m', i),
          { removed: true as const, at: saved - i, saved }
        ])
      );
      const state = newState();
      state.mode = 'on';
      state.seen = state.merged = saved;
      state.autoMemory = { value: 'on', at: 1700000000 };
      state.favorites = { ...structuredClone(old) };
      for (let i = 0; i < favorites; i++) {
        state.favorites[address('f', i)] = {
          hash: '1'.repeat(64),
          on: '2026-12-21',
          at: 1800000000 - i
        };
      }
      const content = {
        schemaVersion: 1,
        forgets: [],
        stops: [],
        markersSince: 0,
        autoMemory: state.autoMemory,
        fields: {},
        favorites: old
      };
      const clock = { now: 1800000000, known: true, right: true };
      const opened = openRecord(state, toRead({ createdAt: saved, content }), clock, () => 'full');
      const saves = opened.save!.record.favorites;
      expect(byteLength(serializeRecord(opened.save!.record))).toBe(bytes);
      expect(bytes).toBeLessThanOrEqual(COOKING_SYNC_MAX_BYTES);
      expect(Object.keys(saves).filter((a) => saves[a].removed)).toHaveLength(markers);
      expect(Object.keys(saves).filter((a) => !saves[a].removed)).toEqual(
        expect.objectContaining({ length: fit })
      );
      // None disappears from the device that has it.
      expect(opened.leftOut).toHaveLength(favorites - fit);
      expect(Object.values(opened.items!.favorites).filter((f) => !f.removed)).toHaveLength(
        favorites
      );
    });
  }
});
