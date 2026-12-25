import { dev } from '$app/environment';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const ssr = false;
export const prerender = false;

export const load: PageServerLoad = () => {
  if (!dev) throw error(404, 'Not found');
};
