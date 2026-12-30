/** Is this device's clock right enough to date what it saves? Rule 21. */
import type { Clock } from './device';

export const MAX_AHEAD_SECONDS = 5 * 60;
const TIMEOUT_MS = 5000;
const seconds = () => Math.floor(Date.now() / 1000);

export async function checkClock(fetcher: typeof fetch = fetch): Promise<Clock> {
  try {
    const response = await fetcher('/api/time', {
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const server = response.ok ? (await response.json())?.now : undefined;
    if (!Number.isSafeInteger(server) || server <= 0) throw new Error('No time');
    const here = seconds();
    const right = here - server <= MAX_AHEAD_SECONDS;
    return { now: right ? here : server, known: true, right };
  } catch {
    return { now: seconds(), known: false, right: false };
  }
}
