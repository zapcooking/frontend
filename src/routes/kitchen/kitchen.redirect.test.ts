import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { load } from './+page.server';

describe('/kitchen', () => {
  it('goes to the feed for now, without the query', async () => {
    const url = new URL('https://zap.cooking/kitchen?tab=global&x=1');
    const answer = await Promise.resolve()
      .then(() => load({ url } as never))
      .catch((e) => e);
    expect(answer).toMatchObject({ status: 302, location: '/feed' });
  });
  it('has no page of its own left', () => {
    expect(existsSync(new URL('./+page.svelte', import.meta.url))).toBe(false);
  });
});
