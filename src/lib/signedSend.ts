/**
 * Sign something as one account and send it, for actions that must not be done
 * by whoever is signed in by the time the signer answers, and that count only
 * once a relay has them: deleting your own posts, and reporting.
 *
 * Not through publishQueue: something waiting in a queue hasn't been sent.
 */
import { publishToRelay } from './rawPublish';
import { collect, type NostrEvent } from './relayCollect';
import { signAs, type EventTemplate } from './signAs';

const SEND_MS = 10_000;
const FIND_MS = 5000;

export interface SendRelays {
  /** One of these has to take it. */
  confirm: string[];
  /** Sent it too, but not waited for. */
  also: string[];
}

export interface SendSteps {
  /** Who asked. Signing by anyone else, or a change of account, stops it. */
  account: string;
  signer: Parameters<typeof signAs>[1];
  currentAccount: () => string;
  relays: SendRelays;
  /** Once one relay has it, how long to wait for the rest. Unset: until all have answered. */
  graceMs?: number;
  sign?: typeof signAs;
  send?: typeof sendSigned;
  find?: typeof findEvent;
}

export type SendResult =
  /** `took`: the `confirm` relays known to have it. */
  | { status: 'sent'; took: string[] }
  | { status: 'not-signed' | 'stopped' }
  /** Try again with `signed`, so it's the same event. */
  | { status: 'unconfirmed'; signed: NostrEvent };

/** The `confirm` relays that took it. */
export async function sendSigned(
  event: NostrEvent,
  { confirm, also }: SendRelays,
  graceMs?: number,
  publish: (url: string) => Promise<unknown> = (url) =>
    publishToRelay(url, { ...event }, SEND_MS, (u) => new WebSocket(u))
): Promise<string[]> {
  const took = new Set<string>();
  for (const url of new Set(also)) if (!confirm.includes(url)) publish(url).catch(() => {});
  let enough = () => {};
  const waited = new Promise<void>((resolve) => (enough = resolve));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const all = Promise.all(
    confirm.map((url) =>
      publish(url).then(
        () => {
          took.add(url);
          // The slow ones still get it: nothing is closed, only not waited for.
          if (graceMs !== undefined) timer ??= setTimeout(enough, graceMs);
        },
        () => {}
      )
    )
  );
  await Promise.race([all, waited]);
  clearTimeout(timer);
  return confirm.filter((url) => took.has(url));
}

/** Which of these relays have this exact event. */
export async function findEvent(id: string, relays: string[]): Promise<string[]> {
  const found = await Promise.all(
    relays.map(async (url) => {
      const { events } = await collect(url, { it: { ids: [id] } }, { timeoutMs: FIND_MS });
      return events.it.some((e) => e.id === id);
    })
  );
  return relays.filter((_, i) => found[i]);
}

export async function signAndSend(
  template: () => EventTemplate,
  steps: SendSteps,
  signed?: NostrEvent
): Promise<SendResult> {
  const { account, relays, sign = signAs, send = sendSigned, find = findEvent } = steps;
  const stopped = () => steps.currentAccount() !== account;
  if (stopped()) return { status: 'stopped' };
  if (!signed) {
    try {
      signed = await sign(account, steps.signer, template());
    } catch (error) {
      console.error('Not signed:', error);
      return { status: stopped() ? 'stopped' : 'not-signed' };
    }
  }
  if (stopped()) return { status: 'stopped' };
  let took = await send(signed, relays, steps.graceMs);
  // One may have taken it without our hearing back.
  if (!took.length) took = await find(signed.id, relays.confirm).catch(() => []);
  return took.length ? { status: 'sent', took } : { status: 'unconfirmed', signed };
}
