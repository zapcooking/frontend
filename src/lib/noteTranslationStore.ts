import { writable, get } from 'svelte/store';
import { browser } from '$app/environment';
import { translate } from '$lib/translation';
import { translateOption } from '$lib/state';

export interface NoteTranslationState {
  status: 'loading' | 'done' | 'error';
  text?: string;
  sourceLang?: string;
  targetLang?: string;
  showingOriginal?: boolean;
  error?: string;
}

const MAX_TRANSLATED_NOTES = 100;

export const noteTranslations = writable<Map<string, NoteTranslationState>>(new Map());

function setEntry(eventId: string, state: NoteTranslationState) {
  noteTranslations.update((map) => {
    const next = new Map(map);
    if (next.size >= MAX_TRANSLATED_NOTES && !next.has(eventId)) {
      const oldest = next.keys().next().value;
      if (oldest !== undefined) next.delete(oldest);
    }
    next.set(eventId, state);
    return next;
  });
}

function resolveTargetLang(): string {
  const opt = get(translateOption);
  if (opt?.lang) return opt.lang;
  if (browser && navigator.language) {
    return navigator.language.split('-')[0] || 'en';
  }
  return 'en';
}

/**
 * Translate a social note's text content inline using the app's existing
 * `src/lib/translation.ts` service (falling back to Google Translate when
 * no explicit translation option was saved yet).
 */
export async function translateNoteInline(eventId: string, content: string): Promise<void> {
  if (!eventId || !content.trim()) return;

  const existing = get(noteTranslations).get(eventId);
  if (existing?.status === 'done') {
    setEntry(eventId, { ...existing, showingOriginal: false });
    return;
  }

  const savedOpt = get(translateOption);
  const targetLang = resolveTargetLang();
  const effectiveOpt =
    savedOpt?.option === 'google' && savedOpt.lang
      ? savedOpt
      : { option: 'google', lang: targetLang, data: savedOpt?.data || '' };

  setEntry(eventId, { status: 'loading', targetLang });

  try {
    const result = await translate(effectiveOpt, content);
    if (!result || typeof result === 'string' || !result.text) {
      throw new Error('Translation returned empty result');
    }
    setEntry(eventId, {
      status: 'done',
      text: result.text,
      sourceLang: result.from?.language?.iso || '',
      targetLang,
      showingOriginal: false
    });
  } catch (err) {
    setEntry(eventId, {
      status: 'error',
      targetLang,
      error: err instanceof Error ? err.message : 'Translation failed'
    });
  }
}

export function toggleNoteTranslationOriginal(eventId: string): void {
  noteTranslations.update((map) => {
    const curr = map.get(eventId);
    if (!curr || curr.status !== 'done') return map;
    const next = new Map(map);
    next.set(eventId, { ...curr, showingOriginal: !curr.showingOriginal });
    return next;
  });
}

export function clearNoteTranslation(eventId: string): void {
  noteTranslations.update((map) => {
    if (!map.has(eventId)) return map;
    const next = new Map(map);
    next.delete(eventId);
    return next;
  });
}
