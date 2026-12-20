import { nip19 } from 'nostr-tools';

/** The first Founders, in order: #1 first. Their place here is their number, whatever Pantry has saved. */
const FIXED_FOUNDER_NPUBS = [
  'npub15u3cqhx6vuj3rywg0ph5mfv009lxja6cyvqn2jagaydukq6zmjwqex05rq',
  'npub1aeh2zw4elewy5682lxc6xnlqzjnxksq303gwu2npfaxd49vmde6qcq4nwx',
  'npub1cgcwm56v5hyrrzl5ty4vq4kdud63n5u4czgycdl2r3jshzk55ufqe52ndy',
  'npub1chakany8dcz93clv4xgcudcvhnfhdyqutprq2yh72daydevv8zasmuhf02',
  'npub16e3vzr7dk2uepjcnl85nfare3kdapxge08gr42s99n9kg7xs8xhs90y9v6',
  'npub150eky5egxszxl7dw2kwn6mkmhag7d6e84eyls22dkjrmjsd89qtsqlve3l'
];

export const FIXED_FOUNDERS: readonly string[] = FIXED_FOUNDER_NPUBS.map(
  (npub) => nip19.decode(npub).data as string
);

/** The fixed number of one of the first Founders, or undefined for anyone else. */
export function fixedFounderNumber(pubkey: string): number | undefined {
  const index = FIXED_FOUNDERS.indexOf(pubkey);
  return index === -1 ? undefined : index + 1;
}
