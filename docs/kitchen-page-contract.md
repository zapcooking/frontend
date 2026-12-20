# Kitchen page settings (v1, proposed)

> **Status: proposed.** This is a new public Nostr format, so nothing may publish one to a
> public relay until Seth approves it. Until then the website only reads it.

A cook's public page is at `zap.cooking/kitchen/<name>`. This record holds what the cook chose for
it: whether it's on, and which recipes and Recipe Packs lead it. The cook signs it.

| Field   | Value                                                                     |
| ------- | ------------------------------------------------------------------------- |
| kind    | `30078` (NIP-78 application data, replaceable per `d` tag)                |
| tags    | `["d", "zapcooking-kitchen-page"]` and `["client", "Zap Cooking"]`        |
| content | Plain JSON, **not encrypted**: everything in it is shown on a public page |
| relays  | Where the app publishes recipes                                           |

```json
{
  "schemaVersion": 1,
  "page": "on",
  "featured": ["30023:<cook's pubkey>:<recipe d tag>"],
  "collections": ["30004:<cook's pubkey>:<pack d tag>"]
}
```

## Rules

1. `page` is `"on"` or `"off"`. Any other value, or no record, means the cook has no page.
2. `featured` has up to 6 recipes (kind `30023`) and `collections` up to 24 Recipe Packs (kind
   `30004`), in the order to show them. Both may be empty or missing. With no featured recipes, the
   newest lead.
3. Only the cook's own recipes and packs count. Ignore the rest, anything past the limits, and
   anything deleted or hidden.
4. **Readers drop records with a bad signature first,** then take the newest `created_at`. For a tie,
   take the lowest `id`.
5. Readers ignore fields they don't know. An app that saves the record keeps them, and doesn't save
   over a record with a higher `schemaVersion` than it knows.
6. Turn the page off by saving `"page": "off"`, so the choices are kept. A NIP-09 deletion of the
   record also turns it off.
7. If too few relays answer to tell, that's an error, not "no page". Never save over settings that
   couldn't be loaded.

The cook's name on zap.cooking and the proof that a blog is theirs stay on our server. They aren't
in this record, because anyone could sign a claim about themselves.

## Why kind 30078

The iPhone and Android apps already read and write it for meal plans and grocery lists. It needs no
new kind number, and the `d` tag keeps it apart from those.

## Switching pages on

Both are read on the server. With either missing, the website behaves as if pages didn't exist.

- `KITCHEN_PAGES_ENABLED`: exactly `true`. It's in `wrangler.jsonc`.
- `KITCHEN_PAGES_ACCOUNTS`: the allowed accounts, as npubs or hex, separated by commas. It's a
  secret on the Cloudflare project, because this repository is public.
