import { assertPayableAmount, invoiceFor } from './invoiceAmount';

/** An invoice for exactly `amountMsats` from a Lightning address. */
export async function fetchLightningAddressInvoice(
  address: string,
  amountMsats: number,
  comment?: string
): Promise<string> {
  assertPayableAmount(amountMsats);
  const [username, domain] = address.split('@');
  const lnurlEndpoint = `https://${domain}/.well-known/lnurlp/${username}`;
  const lnurlResponse = await fetch(lnurlEndpoint);
  if (!lnurlResponse.ok) throw new Error('Failed to resolve lightning address');
  const lnurlData = await lnurlResponse.json();
  if (lnurlData.status === 'ERROR') throw new Error(lnurlData.reason || 'Lightning address error');
  const callbackUrl = new URL(lnurlData.callback);
  callbackUrl.searchParams.set('amount', amountMsats.toString());
  if (comment && lnurlData.commentAllowed) {
    callbackUrl.searchParams.set('comment', comment.substring(0, lnurlData.commentAllowed));
  }
  const invoiceResponse = await fetch(callbackUrl.toString());
  if (!invoiceResponse.ok) throw new Error('Failed to get invoice');
  const invoiceData = await invoiceResponse.json();
  if (invoiceData.status === 'ERROR')
    throw new Error(invoiceData.reason || 'Failed to get invoice');
  if (!invoiceData.pr) throw new Error('No invoice returned');
  return invoiceFor(amountMsats, invoiceData.pr);
}
