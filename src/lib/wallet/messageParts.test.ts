import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { messageParts, signedWords } from './messageParts';

const PIC = 'https://image.example/soup.jpg';
const links = (m: string) => messageParts(m).parts.flatMap((p) => ('url' in p ? [p.url] : []));

describe('what was written with a payment', () => {
  it('is text, links and pictures', () => {
    expect(messageParts(`Try this: https://www.example.com/a?b=1. Look\n${PIC}`)).toEqual({
      parts: [
        { text: 'Try this: ' },
        { url: 'https://www.example.com/a?b=1', before: 'https://', host: 'www.example.com', label: 'example.com/a?b=1' },
        { text: '. Look' }
      ],
      pictures: [PIC]
    });
    expect(messageParts(PIC)).toEqual({ parts: [], pictures: [PIC] });
  });
  it('ends a link where it ends', () => {
    expect(links('(see https://example.com/a)')).toEqual(['https://example.com/a']);
    expect(links('https://example.com/a_(b)!')).toEqual(['https://example.com/a_(b)']);
  });
  it('opens nothing but web pages', () => {
    expect(links('javascript:alert(1) data:text/html,x https:// file:///etc')).toEqual([]);
  });
  it('knows where a link really goes', () => {
    const [link] = messageParts('https://bank.example@evil.example/evil.example').parts;
    expect(link).toMatchObject({ before: 'https://bank.example@', host: 'evil.example' });
  });
  it('makes a picture that does not load a link', () => {
    expect(messageParts(PIC, new Set([PIC]))).toMatchObject({ parts: [{ url: PIC }], pictures: [] });
  });
});

it('believes a sender only by their signature', () => {
  const key = generateSecretKey();
  const zap = finalizeEvent({ kind: 9734, created_at: 1, tags: [], content: PIC }, key);
  expect(signedWords(JSON.parse(JSON.stringify(zap)))).toEqual({ by: getPublicKey(key), said: PIC });
  expect(signedWords(JSON.parse(JSON.stringify({ ...zap, content: PIC + '?' })))).toBeUndefined();
  expect(signedWords({ kind: 9734, content: PIC, pubkey: getPublicKey(key) })).toBeUndefined();
  expect(signedWords({ kind: 9734, content: 'Great soup', pubkey: getPublicKey(key) })).toBeUndefined();
});
