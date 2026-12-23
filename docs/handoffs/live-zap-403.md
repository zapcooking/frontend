# Bug report: zapping the Goats live stream fails — invoice request 403

**Reproduction (2026-11-16, evening EST):** zap button on the live Goats
stream — `naddr1qvzqqqrkvupzpn6956apxcad0mfp8grcuugdysg44eepex68h50t73zcathmfs49qqjx2wrx8pskgce394nrjvrr956rydnp95ursdmz95ckgcnpvsurjvfsvf3nsph9kww`

Decoded: kind `30311`, author `cf45a6ba1363ad7ed213a078e710d24115ae721c9b47bd1ebf4458eaefb4c2a5`,
identifier `e8f8adc1-f90c-426a-887b-1dbad8910bc8` (the live session's
d-tag, no relay hints on the naddr).

**Error shown:** "Couldn't send zap — Failed to get invoice: Invoice
request failed: 403 Forbidden" with an **nginx** HTML error page in the
body.

## What the error tells us

- The zap request flow reached the invoice step: the client resolved the
  stream's zap address from the current 30311's tags, requested an
  invoice, and the invoice endpoint answered **403 with an nginx page**.
- Our own live-zap route answers with JSON errors (403 full / 410 ended /
  404 not-found) — an nginx HTML body is **not** our route. The 403 comes
  from an nginx in front of the LNURL/invoice provider — either the
  upstream our LNURL proxy relays to, or a provider serving the stream's
  Lightning address directly.

## Hypotheses to check, in order

1. **The host's Lightning-address provider refused the invoice request**
   (rate limit, block, or a misconfigured address on the session). Try the
   same zap address from a bare LNURL client outside the app.
2. **Stale/rotated zap address**: confirm the address in the *current*
   30311 tags matches what the host's wallet actually serves. The session
   d-tag here is `e8f8adc1-…` — pull the current event and follow its
   `zap` tag.
3. **Our LNURL proxy chain**: `ed4a9615` routes LNURL calls through the
   app server — check the proxy's logs for this request window and what
   upstream returned the 403.
4. Reproduce while live: start a Goats session, zap it from a second
   account, and watch the proxy logs + the provider response.

## Open questions

- Does this fail for *every* viewer on this stream, or only some (an
  account-dependent block)?
- Does the same zap address work when zapped from the profile page
  instead of the live page (same invoice path, different referrer)?

*Filed from a live-session zap failure; the stream was up (≈17
watchers) when the error occurred.*
