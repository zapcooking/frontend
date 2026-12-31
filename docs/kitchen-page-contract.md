# Kitchen page settings (v1)

> **Status: approved by Seth on 2026-12-20,** and `links` and `more` on 2026-12-27. This is a public Nostr format, so any change to it
> needs Prep's review and then Seth's approval. The website saves
> it from My Kitchen → My page, which is only there for allowed accounts while pages are on.

A cook's public page is at `zap.cooking/kitchen/<name>`. This record holds what the cook chose for
it: whether it's on, which recipes and Recipe Packs lead it, and links to their blog and other
places. The cook signs it.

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
  "collections": ["30004:<cook's pubkey>:<pack d tag>"],
  "links": [
    {
      "title": "Lemon soup",
      "image": "https://myblog.example/soup.jpg",
      "url": "https://myblog.example/lemon-soup/"
    }
  ],
  "more": [{ "title": "My newsletter", "url": "https://news.example/join" }]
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
9. `links` has up to 50 recipes on the cook's own blog, in order, that open there. `more` has up to
   4 other places of theirs. Both are optional. Each entry needs a `title` and a `url`; `image` may
   be empty or missing. Shorten a title past 120 characters in `links`, or 60 in `more`. Addresses are
   plain `https` ones of up to 500 characters, without a port or password. Ignore entries that break
   this, and repeats of an address.
10. **Anyone can sign a link to anywhere, so only show `links` that are on a blog known to be the
    cook's,** where the plain and `www` versions of a hostname are the same blog. The website asks
    our server, for every visit. If the blog isn't connected, it hides them. If that couldn't be
    checked, it shows them without saying the blog is connected.
11. A link isn't a recipe. It never has the blog's description, ingredients or steps in it.
12. Keep the content under 36,000 bytes when saving. Some relays refuse events over 64 KB, and signer
    apps get them encrypted, which is about half as big again. Turning a page off has no limit.

## Where to save it

On the cook's own write relays, plus `wss://nos.lol`, `wss://relay.primal.net` and
`wss://relay.nostr.net`, which the website reads. Never on Pantry, which is for members only.

The cook's name on zap.cooking and the proof that a blog is theirs stay on our server. They aren't
in this record, because anyone could sign a claim about themselves.

## Links and where a visit came from

The website normally hides it (`noreferrer`). Links to the cook's connected blog are the exception: on
their page, in their bio and in `links`, that blog is told the visit came from `https://zap.cooking/`,
and not which page. We record nothing.

## The private list

A cook chooses `links` from a list only they can open, on our server
(`src/lib/blogImport/list.server.ts`, migration 0018). It has titles, dates, and photo and page
addresses, never recipe text. It's deleted by the cook, with their account, or 30 days after it was
last shown. `workers/cron` does the last one, and is deployed separately from the website: **deploy it
and see its hourly job run before loading a real cook's list.** What's in this record doesn't depend on
the list.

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

Before `KITCHEN_PAGES_ALL_MEMBERS`, also:

- A name must keep working after a membership ends.
- `/choices`, `/recipes` and `/editor` need a limit per visitor: any account key can then make them
  ask Pantry and relays.

## Memberships

- **Seeing a page never needs one.** A page stays up when its cook's membership ends.
- **Making or changing a page on the website needs an active membership,** for accounts on the list
  too. The server checks it when My page opens and again before each save. If it can't be checked,
  the website says to try again, never that the cook isn't a member.
- **A current founder counts as a member,** even when the end date Pantry has for them has passed.
  One whose seat was cancelled doesn't.
- **Turning a page off never needs one,** and works when the membership can't be checked.
- This covers the website only. The record is the cook's own, so another app can still change it.
