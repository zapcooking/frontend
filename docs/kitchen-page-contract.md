# Kitchen page settings (v1)

> **Status: approved by Seth on 2026-12-20.** This is a public Nostr format, so any change to it
> needs Prep's review and then Seth's approval. The website saves
> it from My Kitchen → My page, which is only there for allowed accounts while pages are on.

A cook's public page is at `zap.cooking/kitchen/<name>`. This record holds what the cook chose for
it: whether it's on, and which recipes and Recipe Packs lead it. The cook signs it.

| Field   | Value                                                                     |
| ------- | ------------------------------------------------------------------------- |
| kind    | `30078` (NIP-78 application data, replaceable per `d` tag)                |
| tags    | `["d", "zapcooking-kitchen-page"]` and `["client", "Zap Cooking"]`        |
| content | Plain JSON, **not encrypted**: everything in it is shown on a public page |
| relays  | See "Where to save it" below                                              |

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
   anything deleted or hidden. A pack also needs a title, at least one recipe (an `a` tag for kind
   `30023` or `35000`), and a `t` tag of `recipe-pack` or `zap-cooking`.
4. **Readers drop records with a bad signature first,** then take the newest `created_at`. For a tie,
   take the lowest `id`. If that record is empty or can't be read, the cook has no page. Don't go
   back to an older one.
5. `schemaVersion` is a whole number; without one, the record can't be read. If it's higher than a
   reader knows, the reader still uses the fields it knows.
6. Readers ignore fields they don't know. An app that saves the record keeps them, and doesn't save
   over a record with a higher `schemaVersion` than it knows.
7. Turn the page off by saving `"page": "off"`, so the choices are kept. A NIP-09 deletion of the
   record also turns it off.
8. If too few relays answer to tell, that's an error, not "no page". Never save over settings that
   couldn't be loaded. Don't count an empty answer from `nostr.wine`, which refuses records from
   people who aren't its paying members.

## Where to save it

On the cook's own write relays, plus `wss://nos.lol`, `wss://relay.primal.net` and
`wss://relay.nostr.net`, which the website reads. Never on Pantry, which is for members only.

The cook's name on zap.cooking and the proof that a blog is theirs stay on our server. They aren't
in this record, because anyone could sign a claim about themselves.

## Why kind 30078

The iPhone and Android apps already read and write it for meal plans and grocery lists. It needs no
new kind number, and the `d` tag keeps it apart from those.

## Switching pages on

All are read on the server. Without the first, the website behaves as if pages didn't exist.

- `KITCHEN_PAGES_ENABLED`: exactly `true`. It's in `wrangler.jsonc`.
- `KITCHEN_PAGES_ACCOUNTS`: the allowed accounts, as npubs or hex, separated by commas. It's a
  secret on the Cloudflare project, because this repository is public.
- `KITCHEN_PAGES_ALL_MEMBERS`: exactly `true` opens pages to every Cook+ member and ignores the
  list. Anything else keeps them to the list, for a pilot. It's in `wrangler.jsonc`. **Leave it off
  until Pantry keeps a name working after a membership ends,** or those pages' addresses stop too.

### Before switching pages on

Even for a pilot:

- Pantry must keep a name's end date in step with renewals (member-relay #20, with the step in its
  deploy notes that repairs names). Without it, a renewed cook can be asked for a new name.
- `mayEditKitchenPage` must let in current founders whose end date has passed, once Pantry says who
  they are (`founder` is `current`, from #1195), and nobody whose founder seat was cancelled.

Before `KITCHEN_PAGES_ALL_MEMBERS`, also:

- A name must keep working after a membership ends.
- `/choices`, `/recipes` and `/editor` need a limit per visitor: any account key can then make them
  ask Pantry and relays.

## Memberships

- **Seeing a page never needs one.** A page stays up when its cook's membership ends.
- **Making or changing a page on the website needs an active membership,** for accounts on the list
  too. The server checks it when My page opens and again before each save. If it can't be checked,
  the website says to try again, never that the cook isn't a member.
- **Turning a page off never needs one,** and works when the membership can't be checked.
- This covers the website only. The record is the cook's own, so another app can still change it.
