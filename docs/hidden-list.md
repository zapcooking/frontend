# The hidden list (v1)

Posts and accounts the two admins have hidden for everyone. Web, Android and iOS apply it the same way.
Web code: `src/lib/hiddenList.ts` (format), `src/lib/blockedAccounts.ts` (the filter). Change this file
and those together.

An admin adds and undoes entries on `/admin/reads-moderation`. Nothing else adds to it: no word match
and no report. It isn't the article list at `/api/reads/moderation`, which can block an author on a
word. Don't use that one for this.

## The address

`GET https://zap.cooking/api/hidden`, no sign-in:

```json
{ "version": 1, "accounts": [], "posts": [], "addresses": [] }
```

Every entry is a hash, as 64 lower-case hex characters: the SHA-256 of this text in UTF-8.

| Field       | Hash of                                                               | Hides                                   |
| ----------- | --------------------------------------------------------------------- | --------------------------------------- |
| `accounts`  | the account's public key, 64 lower-case hex characters                | everything from that account            |
| `posts`     | the event ID, 64 lower-case hex characters                            | that one post                           |
| `addresses` | `<kind>:<pubkey>:<d>`, with the `d` tag exactly as it is in the event | every version of that recipe or article |

To check your code (the text is the letter `a`, 64 times):

```
ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb
```

The list has hashes so it can't be read as a directory of the worst posts. It gives no IDs, reasons,
notes or dates. Someone who already has a post's ID can still work out whether it's on the list.
Don't log a match or send it anywhere.

## What to hide

- Posts, recipes, articles, comments and Bites, from the network or saved on the device, in feeds,
  search, threads, profiles and notifications. Also the account's profile.
- A repost (kind 6 or 16) of something hidden. Check the event inside it. If it's empty, check its
  `e`, `p` and `a` tags.
- A zap receipt (kind 9735) from a hidden account: the `P` tag, or the author of the request in
  `description`.
- For kinds 30000 to 39999, check the address as well as the ID. An edit gets a new ID.
- Someone who quotes or answers a hidden post keeps their own post. The quoted part is left out.
- For a kind 22 Bite: it's out when its creator's 34236 copy is hidden (`docs/bites-contract.md`).

## What to leave alone

- **The signed-in person's own events**, even when their account or post is hidden. Without them an app
  could take their follow list or meal plan for empty and save over it.
- **Private messages**, and the relay lists that say where to send one: kinds 4, 1059, 10002 and 10050.

## Loading it

- Fetch it when the app opens, and at most every 5 minutes when it comes back to the front.
- A good copy is a 200 whose JSON has `version` 1 and all three lists, with nothing but hashes in them.
  Save it. Anything else is a failed load: keep the last good copy, however old. **Never treat a failed
  load as an empty list.** The address answers 503 when it can't read the list.
- The first feed may wait for it, for one second at most. Then show the feed, and take hidden posts off
  the screen when the list arrives.
- A new copy replaces the saved one, so an entry that's gone is shown again. Filter saved posts when
  they're read instead of deleting them, so an undo needs no update.
- A change takes about two minutes to reach everyone.
- Ignore fields you don't know. `version` changes only if an older app would misread the new format.

The three spam accounts in `src/lib/blockedAccounts.ts` and the Bites list at `/api/bites/hidden` are
separate, and still apply.
