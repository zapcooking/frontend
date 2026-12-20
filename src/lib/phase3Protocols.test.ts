import { describe, it, expect } from 'vitest';
import { getContentWarning, buildContentWarningTag } from './contentWarning';
import { buildDeletionTags } from './eventDeletion';
import { encryptPrivateKeyNip49, decryptPrivateKeyNip49, bytesToHex } from './nip49';
import { buildRecipeJsonLd, toIso8601Duration, serializeJsonLdScript } from './recipeJsonLd';
import { generateSecretKey } from 'nostr-tools';

describe('NIP-36 contentWarning', () => {
  it('returns null when no content-warning tag exists', () => {
    expect(getContentWarning({ tags: [['t', 'food']] })).toBeNull();
    expect(getContentWarning(undefined)).toBeNull();
  });

  it('extracts empty or non-empty content warning reasons', () => {
    expect(getContentWarning({ tags: [['content-warning']] })).toBe('');
    expect(getContentWarning({ tags: [['content-warning', '  spicy chili  ']] })).toBe('spicy chili');
    expect(buildContentWarningTag(' spoilers ')).toEqual(['content-warning', 'spoilers']);
  });
});

describe('NIP-09 buildDeletionTags', () => {
  it('includes e and k tags for kind 1 notes', () => {
    expect(buildDeletionTags({ id: 'abc', kind: 1, pubkey: 'pk1' })).toEqual([
      ['e', 'abc'],
      ['k', '1']
    ]);
  });

  it('includes a coordinate tag for parameterized replaceable recipes (30023)', () => {
    expect(
      buildDeletionTags({
        id: 'ev1',
        kind: 30023,
        pubkey: 'pk1',
        tags: [['d', 'tacos-al-pastor']]
      })
    ).toEqual([
      ['e', 'ev1'],
      ['k', '30023'],
      ['a', '30023:pk1:tacos-al-pastor']
    ]);
  });
});

describe('NIP-49 ncryptsec encrypt/decrypt', () => {
  it('round-trips a private key with a strong passphrase', () => {
    const skHex = bytesToHex(generateSecretKey());
    // Use low logn=12 in unit tests for speed while verifying full NIP-49 format
    const encrypted = encryptPrivateKeyNip49(skHex, 'correct-horse-battery', 12);
    expect(encrypted.startsWith('ncryptsec1')).toBe(true);
    expect(decryptPrivateKeyNip49(encrypted, 'correct-horse-battery')).toBe(skHex);
  });

  it('rejects short passphrases and invalid keys', () => {
    const skHex = bytesToHex(generateSecretKey());
    expect(() => encryptPrivateKeyNip49(skHex, 'short', 12)).toThrow(/at least 8/);
    expect(() => encryptPrivateKeyNip49('not-hex', 'long-enough-pass', 12)).toThrow(/Invalid/);
  });
});

describe('Schema.org Recipe JSON-LD', () => {
  it('converts human durations to ISO 8601', () => {
    expect(toIso8601Duration('30 mins')).toBe('PT30M');
    expect(toIso8601Duration('1 hour 15 minutes')).toBe('PT1H15M');
    expect(toIso8601Duration('2h')).toBe('PT2H');
    expect(toIso8601Duration('20')).toBe('PT20M');
    expect(toIso8601Duration('')).toBeUndefined();
  });

  it('builds structured Recipe JSON-LD and escapes script tags safely', () => {
    const ld = buildRecipeJsonLd(
      {
        created_at: 1_700_000_000,
        tags: [
          ['d', 'sourdough'],
          ['title', 'Country Sourdough </script><script>alert(1)</script>'],
          ['summary', 'Crusty artisan bread'],
          ['image', 'https://cdn.example/bread.jpg'],
          ['t', 'nostrcooking'],
          ['t', 'baking'],
          ['t', 'sourdough']
        ],
        content: `## Details\n- ⏲️ Prep time: 30 mins\n- 🍳 Cook time: 45 mins\n- 🍽️ Servings: 1 loaf\n\n## Ingredients\n- 500g flour\n- 350g water\n\n## Directions\n1. Mix flour and water.\n2. Bake at 450F.`
      },
      { url: 'https://zap.cooking/recipe/naddr1test', authorName: 'Chef Alice' }
    );

    expect(ld).not.toBeNull();
    expect(ld?.['@type']).toBe('Recipe');
    expect(ld?.prepTime).toBe('PT30M');
    expect(ld?.cookTime).toBe('PT45M');
    expect(ld?.recipeYield).toBe('1 loaf');
    expect(ld?.keywords).toBe('baking, sourdough');
    expect(ld?.recipeIngredient).toEqual(['500g flour', '350g water']);
    expect(Array.isArray(ld?.recipeInstructions)).toBe(true);

    const scriptHtml = serializeJsonLdScript(ld!);
    expect(scriptHtml).not.toContain('</script><script>');
    expect(scriptHtml).toContain('\\u003c/script>');
  });
});
