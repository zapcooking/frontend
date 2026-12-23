# Bites contract (v1)

A Bite is a short cooking video. Web shows them at `/bites`. Android and iOS should read and publish
them the same way. Web code: `src/lib/bites/`. Change this file and `rules.ts` together.

## Publishing

Kind **34236** (NIP-71, addressable short video), one event per clip.

| Field          | Value                                                                       |
| -------------- | --------------------------------------------------------------------------- |
| `content`      | the caption, or empty. Hashtags in it stay text                             |
| `d`            | random, made once with the draft and kept through every retry               |
| `title`        | see below. Left out when there is none                                      |
| `published_at` | unix seconds, as text, of the first signing. Kept if it's signed again      |
| `alt`          | `Cooking video: {title}`, or `Cooking video` without one                    |
| `duration`     | seconds                                                                     |
| `imeta`        | one: `url`, `m`, `dim`, `size`, `duration`, plus `x` and `image` when known |
| `t`            | `zapcooking` and `foodstr`                                                  |
| `a`            | the linked recipe, if there is one (below)                                  |
| `client`       | `Zap Cooking` and our handler address                                       |

- There's one text field, the caption (500 characters at most). `title` is its first line, cut at a
  word to 100 characters at most. No caption: the linked recipe's title. Neither: no `title` tag.
- **Showing one:** if the caption starts with the title, show only the caption.
- `x` is the hash of the file the server **serves**. If the server changed the file, or doesn't say,
  leave it out.
- MP4 or MOV, up to 60 seconds and 50 MB. Remove location data before the first byte is uploaded,
  and anything in the file you don't recognise. If that can't be done and checked, don't upload it.
- **Publish to** `wss://nos.lol`, `wss://relay.nostr.net` and `wss://relay.primal.net`. It's live when
  one of them confirms it.
- **Retries:** send the same signed event again. If the creator changed something, or the relays say
  it's too old, sign again with the same `d` and a later `created_at`, so it replaces the first. Before
  saying it failed, look for the event id on those relays: the confirmation may have been lost.

### Recording

In-app recordings are 1 to 15 seconds in all, 720 by 1280, aiming for 10 MB or less. Chosen videos can
be up to 60 seconds. Either way the file is an ordinary (not fragmented) MP4 or MOV; a recording is
H.264 and AAC, and passes the same location check as a chosen video. Nothing is uploaded before the
creator taps Post. Keep the shots and the finished video on the device, for that account only, until
the Bite is live or discarded.

### Recipe link

```json
["a", "30023:<author pubkey>:<recipe d>", "<relay hint>"]
```

Use the first `a` tag starting `30023:` and ignore the others (diVine uses `a` for series and for
other clips). Fetch it, and show **View recipe** only if it's a recipe Zap Cooking shows. If it isn't
found, show no button and no error, and look again the next time the clip is in view.

## Deleting

One kind **5** event, signed by the creator. Only the creator of a clip is offered this.

| Field        | Value                                                                     |
| ------------ | ------------------------------------------------------------------------- |
| `content`    | empty                                                                     |
| `created_at` | now, or the date of the newest version named that's up to 5 minutes ahead |
| `a`          | `34236:<pubkey>:<d>` for each clip named. None for kind 22                |
| `e`          | the id of every version found                                             |
| `k`          | each kind named, once                                                     |

- **Name the copies too.** First look for the creator's other posts of the same video (same `x` or
  video URL), kind 22 or 34236, or one of them takes the deleted clip's place. Look for 4 seconds at
  most, then go on with what was found. Never name another creator's post.
- **What counts as the same video:** the same URL, or the same `x` if it's a real SHA-256 (64 hex
  characters, not all the same, not the hash of an empty file). Take both only from the video's own
  `imeta`. Two clips sharing a logo, or both with a blank `x`, are different videos.
- **Send it to** every relay under Reading, and to up to three others the clip was seen on or its link names. It's deleted when one
  of the three relays we publish to confirms it. If none does, look for the event id on them, then say
  it isn't confirmed and leave the clip where it is. Trying again sends the same signed event. Don't
  put it in a queue and call it deleted.
- **A saved draft with the same `d`** would bring the Bite back. Discard it if it still matches what was
  signed. If it was changed, give it a new `d` and drop the signed event.
- The video and poster files stay on their server. Say so before deleting.

## Reading

Kinds **22** and **34236**.

| Relay                      | `#t`                                                   |
| -------------------------- | ------------------------------------------------------ |
| `wss://nos.lol`            | the cooking list                                       |
| `wss://relay.nostr.net`    | the cooking list                                       |
| `wss://relay.primal.net`   | the cooking list                                       |
| `wss://nostr.wine`         | the cooking list                                       |
| `wss://relay.divine.video` | `foodstr` alone. Asked for several, it returns nothing |

Page each relay separately with `until`, newest first. Relays compare tags exactly, so a clip tagged
only `Foodstr` isn't found.

### Which clips belong

All of these, comparing tags in lower case:

1. Kind 22 or 34236, a valid signature, and at least one `https` video URL in `imeta`.
2. A `t` tag from the **cooking list**: `foodstr zapcooking cookstr cooking homecooking homecook
recipe recipes baking breadbaking sourdough bbq grilling mealprep fermentation cookingtips
cookingvideo`
3. No `t` tag from the **off-topic list**: `comedy funny meme memes memestr goblin ufc sports
localsports news newspaper media politics`
4. Not adult:
   - no `content-warning` tag, whatever it says;
   - no `t` tag from `nsfw porn gayporn sex nude nudity xxx hentai anal blowjob cum cumshot fellatio
pussy tits breasts`;
   - none of `nsfw porn xxx hentai blowjob cumshot` as a whole word in the title or caption.
5. 15 or fewer different `t` tags.
6. 60 seconds or shorter, rounded to the nearest second. If the event doesn't say, check when the
   video loads.
7. Not on the hidden list (below), and not dated more than 10 minutes ahead.

`food`, `foodie` and `chef` alone never qualify a clip: on our relays those tags bring in unlabelled
porn and comedy. A recipe link alone doesn't qualify one either.

A clip that doesn't belong here still opens by its link, behind its content warning if it has one.

### The hidden list

Clips we've taken out of Bites. The list is `src/lib/bites/hidden.ts`. The website has it built in, and
apps read the same list from `https://zap.cooking/api/bites/hidden`:

```json
{ "version": 1, "pubkeys": [], "addresses": [], "ids": [] }
```

| Field       | Entries                     | Hides                                            |
| ----------- | --------------------------- | ------------------------------------------------ |
| `pubkeys`   | 64-character lower-case hex | everything from that creator                     |
| `addresses` | `34236:<pubkey>:<d>`        | every version of that clip, and its kind 22 copy |
| `ids`       | 64-character lower-case hex | that one event (kind 22 clips)                   |

- **Apps:** fetch it when Bites opens, at most once an hour, and keep the last good copy. The hour
  counts from the last good copy: after a failure, try again the next time Bites opens. A change is at
  the address within about 5 minutes of the deploy.
- A good copy is a 200 whose JSON has `version` 1 and all three lists. For anything else, use the saved
  copy. If there's none yet, show the feed by the other rules and apply the list as soon as it arrives.
- A new copy replaces the saved one: an entry that's gone is shown again. Ignore fields you don't know.
- `version` changes only if an older app would misread the new format.

### Versions, copies and deletions

1. Check signatures first.
2. Keep the newest version per `kind:pubkey:d`, and apply the rules to that one only. If it no longer
   qualifies, the clip is out: don't fall back to an older version.
3. For one creator, the same `x` or the same video URL is one clip (see Deleting for what counts). Keep the 34236 copy over the 22.
   If the creator deleted the 34236, its newest version has a `content-warning`, or it's on the hidden
   list, the 22 is out too.
   Relays can't look up a video URL, so ask them for the 34236 events of the kind 22 clip's creator.
4. Ask the same relays for the creator's own kind 5 events. An `e` tag takes down that event; an `a`
   tag takes down versions dated at or before the request.

The signed-in viewer's mutes apply on top.

**Opening one clip by its link:** ask for its creator's kind 5 events as in step 4, because a relay may
keep serving a deleted clip. If no relay answers, show the clip, and take it down if an answer comes
late. Don't say a clip was deleted just because it can't be found.

## Links

`/{naddr}` for kind 34236 and `/{nevent}` for kind 22, with relay hints.
