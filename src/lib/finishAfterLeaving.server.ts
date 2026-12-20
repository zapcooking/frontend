import type { RequestHandler } from '@sveltejs/kit';

/**
 * Cloudflare can stop a request when the person leaves. This keeps it going until it
 * has given back the credit or free message it was holding.
 */
export function finishAfterLeaving(handler: RequestHandler): RequestHandler {
  return (event) => {
    const work = Promise.resolve(handler(event));
    event.platform?.ctx?.waitUntil(work.catch(() => {}));
    return work;
  };
}
