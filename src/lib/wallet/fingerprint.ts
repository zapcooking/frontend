// FNV-1a fingerprint of wallet data (NWC connection string / Spark wallet
// id). Safe for storage keys and records — unlike the raw NWC string,
// which is a live payment authorization.
export function fingerprintWalletData(data: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}
