import { NDKRelay } from '@nostr-dev-kit/ndk';
import { getEventHash, verifyEvent, type Event as SignedEvent } from 'nostr-tools/pure';

/**
 * Checks the id and signature of every event an NDK relay sends, before NDK
 * counts it as seen, saves it or hands it to a subscription.
 *
 * Only events from NDK's own cache skip this: it stores them without a
 * signature.
 */

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

/**
 * Events that passed, as id + signature. The same event comes from several
 * relays, and checking a signature is the slow part. Events that failed are
 * never kept here.
 */
const MAX_PASSED = 5000;
const passed = new Set<string>();

export function isSignedEvent(value: unknown): value is SignedEvent {
  if (!value || typeof value !== 'object') return false;
  const { id, pubkey, sig, kind, created_at, content, tags } = value as SignedEvent;
  if (typeof id !== 'string' || !HEX_64.test(id)) return false;
  if (typeof pubkey !== 'string' || !HEX_64.test(pubkey)) return false;
  if (typeof sig !== 'string' || !HEX_128.test(sig)) return false;
  try {
    // A plain copy: nostr-tools trusts an object it has marked as checked.
    const event = { id, pubkey, sig, kind, created_at, content, tags };
    // The id first, worked out from the content. What passed before is looked
    // up only after that.
    if (getEventHash(event) !== id) return false;
    const key = id + sig;
    if (passed.has(key)) return true;
    if (!verifyEvent(event)) return false;
    if (passed.size >= MAX_PASSED) passed.delete(passed.values().next().value!);
    passed.add(key);
    return true;
  } catch {
    return false;
  }
}

/** The part of NDK's relay subscription used here. NDK doesn't export the class. */
interface RelaySubscription {
  onevent: (event: unknown) => void;
}

const checkedRelays = new WeakSet<object>();
const checkedSubscriptions = new WeakSet<object>();

function checkRelay(relay: NDKRelay): void {
  if (checkedRelays.has(relay)) return;
  checkedRelays.add(relay);
  const request = relay.req;
  relay.req = (sub) => {
    // NDK sends the same subscription again after a login.
    if (!checkedSubscriptions.has(sub)) {
      checkedSubscriptions.add(sub);
      const target = sub as unknown as RelaySubscription;
      const receive = target.onevent.bind(sub);
      target.onevent = (event) => {
        if (isSignedEvent(event)) receive(event);
      };
    }
    request(sub);
  };
  // Checked above, so NDK doesn't have to do it again.
  relay.trusted = true;
}

/** Every NDK relay, however it was made. Installing twice does nothing. */
export function checkRelayEvents(): void {
  const proto = NDKRelay.prototype as unknown as {
    subscribe: NDKRelay['subscribe'] & { checksEvents?: true };
  };
  const original = proto.subscribe;
  if (original.checksEvents) return;
  const subscribe: typeof original = function (this: NDKRelay, subscription, filters) {
    checkRelay(this);
    original.call(this, subscription, filters);
  };
  subscribe.checksEvents = true;
  proto.subscribe = subscribe;
}
