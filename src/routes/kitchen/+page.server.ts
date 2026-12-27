/**
 * `/kitchen` was a second feed page that opened on posts from anyone. It goes to
 * `/feed` now. Temporary, because `/kitchen/<name>` is a cook's public page and
 * this address may get a page of its own. The query is dropped: the old tabs
 * here were never in the address.
 */

import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = () => {
  throw redirect(302, '/feed');
};
