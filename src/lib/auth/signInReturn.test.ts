import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterSignInTarget, afterSignupTarget } from './afterAuth';
import { safeRedirect, signInPath } from './signInReturn';

const SITE = 'https://zap.cooking';

describe('coming back after signing in', () => {
  for (const path of [
    '/my-kitchen',
    '/my-kitchen/grocery/abc-123',
    '/create?draft=draft_1&from=cheffy',
    '/my-kitchen/planner?week=2026-W51#wed',
    '/my-kitchen/grocery/a%20b%26c?q=salt%20%26%20pepper&redirect=/feed'
  ]) {
    it(`returns to ${path}, for sign-in and signup`, () => {
      const input = {
        url: new URL(signInPath(new URL(path, SITE)), SITE),
        resumeInPlace: false,
        fallback: '/feed'
      };
      expect(input.url.pathname).toBe('/login');
      expect(afterSignInTarget(input)).toBe(path);
      expect(afterSignupTarget(input)).toBe(path);
    });
  }
});

describe('a redirect that is not a page on this site', () => {
  for (const value of [
    'https://evil.example/login',
    'HTTPS://zap.cooking/feed',
    '//evil.example',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/..//evil.example',
    '/.//evil.example',
    '/feed/..//evil.example',
    '/%2e%2e//evil.example',
    '//',
    'http://[',
    '//[',
    'javascript:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,hi',
    'evil.example',
    '@evil.example',
    '',
    '/login',
    '/login/',
    '/login?redirect=/login'
  ]) {
    it(`${JSON.stringify(value)} goes to the usual page instead`, () => {
      expect(safeRedirect(value)).toBeNull();
      const url = new URL(`/login?redirect=${encodeURIComponent(value)}`, SITE);
      const input = { url, resumeInPlace: false, fallback: '/feed' };
      expect(afterSignInTarget(input)).toBe('/feed');
      expect(afterSignupTarget(input)).toBe('/feed');
    });
  }

  it('is ignored on other pages too: sign-in stays there', () => {
    const url = new URL('/recipes?redirect=//evil.example', SITE);
    expect(afterSignInTarget({ url, resumeInPlace: false, fallback: '/feed' })).toBeNull();
  });

  it('an address in the query of one of our pages is fine', () => {
    expect(safeRedirect('/souschef?url=https://other.example/pie')).toBe(
      '/souschef?url=https://other.example/pie'
    );
  });
});

describe('pages that need an account', () => {
  for (const page of [
    'create',
    'fork/[slug]',
    'list/create',
    'list/[slug]/fork',
    'my-kitchen',
    'my-kitchen/planner',
    'my-kitchen/grocery',
    'my-kitchen/grocery/[id]',
    'my-store',
    'my-store/edit/[id]',
    'my-store/kitchen',
    'my-store/new'
  ]) {
    it(`/${page} remembers where the visitor was going`, () => {
      const file = join(__dirname, '../../routes', page, '+page.svelte');
      const source = readFileSync(file, 'utf8');
      // The My Store pages share one gate, which sends visitors to sign in.
      const gate = source.includes('<StoreGate')
        ? readFileSync(join(__dirname, '../../components/marketplace/StoreGate.svelte'), 'utf8')
        : '';
      expect(source + gate).toContain('goto(signInPath())');
      expect(source).not.toMatch(/goto\(['"`]\/login['"`]\)/);
    });
  }
});
