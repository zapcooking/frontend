import { expect, it } from 'vitest';
import { load } from './+page.server';

function sentTo(query: string): string {
  try {
    load({ url: new URL(`https://zap.cooking/membership/pro-kitchen-checkout${query}`) } as never);
  } catch (e) {
    const { status, location } = e as { status: number; location: string };
    expect(status).toBe(302);
    return location;
  }
  throw new Error('expected a redirect');
}

for (const query of [
  '',
  '?period=monthly',
  '?payment=canceled',
  '?payment=canceled&session_id=cs_1',
  '?payment=success',
  '?session_id=cs_1'
])
  it(`a visit (${query || 'no query'}) goes to the membership page`, () => {
    expect(sentTo(query)).toBe('/membership');
  });

it('a return from a paid card checkout is still confirmed', () => {
  expect(sentTo('?payment=success&session_id=cs_1')).toBe(
    '/membership/confirmation?tier=pro&payment_method=stripe&session_id=cs_1'
  );
  expect(sentTo('?payment=success&session_id=a%26tier%3Dcook')).toBe(
    '/membership/confirmation?tier=pro&payment_method=stripe&session_id=a%26tier%3Dcook'
  );
});
