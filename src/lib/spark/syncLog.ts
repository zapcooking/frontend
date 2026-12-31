/**
 * Whether a sync brought both the balance and the payment list up to date.
 * The SDK only says so in one line of its log. That line is looked for here;
 * nothing of any line is kept, shown or sent.
 */
import type { LogEntry, Logger } from '@breeztech/breez-sdk-spark/web';

/** Only the lines about syncing are asked for. */
export const SYNC_LOG_FILTER = 'breez_sdk_spark::sdk::sync=info';

const UP_TO_DATE =
  /sync_wallet_internal: Wallet sync completed in .*InternalSyncedEvent \{ wallet: true, wallet_state: true,/;

const waiting = new Set<(instanceId: string) => void>();

export const syncLogger: Logger = {
  log({ line, instanceId }: LogEntry) {
    if (instanceId && UP_TO_DATE.test(line)) for (const tell of waiting) tell(instanceId);
  }
};

/** Watches for that line from one wallet, until `stop`. */
export function watchSync(instanceId: string) {
  let seen = false;
  const tell = (from: string) => {
    if (from === instanceId) seen = true;
  };
  waiting.add(tell);
  return { seen: () => seen, stop: () => void waiting.delete(tell) };
}
