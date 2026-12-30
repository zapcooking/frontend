/** Our server's time, in seconds, so a device can tell whether its own clock is ahead. */
import { json } from '@sveltejs/kit';

export const prerender = false;

export const GET = () =>
  json({ now: Math.floor(Date.now() / 1000) }, { headers: { 'cache-control': 'no-store' } });
