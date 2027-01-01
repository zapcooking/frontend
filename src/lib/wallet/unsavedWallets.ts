/**
 * The Spark wallets made in this browser that no backup was seen of yet, per account.
 * Relays that don't answer can't say a wallet has no backup; this can.
 */
const key = (pubkey: string) => `zapcooking_unsaved_wallets_${pubkey}`;

function read(pubkey: string): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(key(pubkey)) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export const isUnsaved = (pubkey: string, walletId: string) => read(pubkey).includes(walletId);

export function setUnsaved(pubkey: string, walletId: string, unsaved: boolean) {
  const others = read(pubkey).filter((id) => id !== walletId);
  const ids = unsaved ? [...others, walletId] : others;
  try {
    if (ids.length) localStorage.setItem(key(pubkey), JSON.stringify(ids));
    else localStorage.removeItem(key(pubkey));
  } catch {
    // Storage blocked: the relays are asked instead.
  }
}
