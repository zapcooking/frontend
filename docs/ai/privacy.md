# AI privacy boundaries

**What is true today:** every AI feature sends the user's input (chat messages, photos,
pantry and dietary details, recipe text, imported page text) to **OpenAI's standard API**
for inference. Zap Cooking does not offer confidential inference or fully private AI.
Phase 1 does two narrower things: it stops our own logs from recording that content, and
it makes the provider an explicit, per-feature choice that can never silently change.

## Data flow per request

```
device ──HTTPS──▶ Cloudflare Worker (our route) ──HTTPS──▶ OpenAI
                  • NIP-98 identity check           sees: prompt, images / image URL,
                  • membership / rate limit /         model output
                    trial / credit (pubkey-keyed)   does not see: the user's pubkey,
                  • builds prompt, keeps no copy      auth header, IP (sees ours)
                  • logs ONE content-free line
```

- Images (base64) are forwarded and never stored. Note-review sends an https image URL that
  the provider fetches; our infrastructure never fetches it.
- Nothing from a request is persisted server-side by the AI path, except what was already
  persisted: trial-turn rows (pubkey + request id, no content), note-review credit balance,
  rate-limit counters (salted hashes), and the public Nourish event for a public recipe.
- The provider credential lives in `$lib/server/ai` only. The production build was
  checked: no `OPENAI_API_KEY` or provider URL appears in the client bundle.

## Logging policy (enforced in code and tests)

**Allowed**, and only through `logAiCall` (`src/lib/server/ai/privacy.ts`):

```
[ai] id=<random uuid> feature=<id> provider=<id> model=<id> outcome=<ok|category>
     http=<status> ms=<duration> ttfb_ms=<…> req_chars=<…>
     tokens_max=<reply limit> tokens_in=<…> tokens_out=<…> tokens_total=<…>
     cut_off=<length|filter>   (only when the provider stopped early)
```

There is no user identifier in that line, so it cannot be joined into a per-user trail.
A second line with the same `id` and `outcome=invalid_output|empty_response` marks a call
whose output failed parsing. Meal plan, recipe import, Nourish score and Nourish scan log two
lines with the same `id` when the JSON can't be read, and both carry `cut_off`, so count unique
ids, not lines.

**Never logged:** prompts and conversations; model output; recipe contents; pantry
contents; grocery lists; dietary preferences; images or base64; user-supplied URLs; Nostr
keys, public or private; auth headers; credentials; raw provider error bodies.

**Exceptions in route code** go through `safeErrorSummary(err)`: class name only (plus
category for `AiError`). Messages are dropped because they carry content: V8's JSON
`SyntaxError` quotes the text it failed on, fetch errors quote URLs, membership errors
can quote pubkeys. `AiError` itself carries no content: its message is the category, and
it holds no reference to the request, response or provider body.

### What Phase 1 removed

| Where | Removed |
|---|---|
| Cheffy chat, meal plan, pantry scan, ask-photo, note-review, Nourish score, Nourish scan | Raw OpenAI error bodies (can echo the prompt or the image URL) |
| Pantry scan | Raw model output on parse failure (the user's pantry) |
| Nourish score, Nourish scan | Raw model output on parse failure (the recipe analysis) |
| ask-photo, note-review | The provider's error message on image failures (can quote the user-supplied URL) |
| note-review | The note id on auth rejections and image failures (tied a member's activity to a note) |
| Nourish compute | The recipe d-tag on publish (with timing, recorded what a member looked at) |
| Extract-recipe (public) | Per-success `{ ipHash, urlHost }` (a pseudonymous per-user import trail) |
| All AI routes + Nourish membership check | Whole exception objects (message + stack) in catch-alls and membership/credit error paths |

### What was kept (and why; see founder decisions)

- `parseRecipe` URL-fetch failures log the **normalized error code and upstream HTTP
  status** only. (Phase 1 review removed the hostname and the exception message: the
  hostname is part of a member-submitted URL.)
- `/api/admin/nourish/rescore` logs a **generic action and outcome** (`action=rescore
  outcome=started|published|publish_failed`, macros yes/omitted, label count). Review
  removed the admin pubkey, recipe d-tag and free-text reason; there is no restricted
  audit log in the codebase to move them to, and none was built.
- The Nourish publisher logs **relay success counts** only, and failures via
  `safeErrorSummary` (no recipe identifiers, no exception objects).
- NIP-98 rejection **reason codes**, KV-binding warnings, meal-plan validation **codes**,
  Nourish macro-omission **reasons**: fixed strings, no user data.

### How it's tested

`src/lib/server/ai/aiRoutes.privacy.test.ts` drives every AI route for real, with
synthetic **privacy markers** seeded into prompt, pantry, dietary exclusion, image bytes,
image URL, credential, pubkey, model output and provider error text. It runs success and
seven failure modes per route (provider 500, image 400, 429, malformed JSON, empty,
network error, timeout), captures every console call serialized as a log pipeline would
(`util.inspect`, stacks included), and fails if any marker appears. A mutation check
during development (re-adding one old-style log line) confirmed the suite catches it.
It also asserts the client never receives the provider's raw error text.

## Cooking preferences (beta)

Behind `PUBLIC_KITCHEN_PROFILE_ENABLED` (off by default). The profile is stored on the
device only. Cheffy sends at most three structured values (household servings, weeknight
time limit, pantry-first boolean), plus the dietary goal under its own opt-in (below), and only those that apply to the message, when the cook
turns the toggle on. Pantry contents are never part of it.

Behind `PUBLIC_USUAL_SWAPS_ENABLED` (off in production) it can also send up to 10 ingredient swaps
the cook typed, such as "milk → oat milk", under the same toggle and only with recipe requests. This
is the only free text in the preferences. See "Swaps I always make" in
[kitchen-profile.md](./kitchen-profile.md).

Organic memory (same flag) keeps, on the device only, how each saved preference was learned
(source and day) and, for the weeknight-limit suggestion, the slot key and total minutes of
recent weeknight dinners the cook picked in the planner. No recipe names, message text or
transcripts. Nothing is saved without a tap, and none of it is sent. See
[kitchen-profile.md](./kitchen-profile.md).

Keto dinner drafts (same flag) are matched on the device and send nothing to the AI
provider. A saved dietary goal is a fourth profile value. Cheffy sends it only when the cook
turns on its separate "Also share my dietary goal" opt-in, and Plan with Cheffy asks before
adding it to a plan request.

## Known privacy issue: plaintext recipe references on grocery lists

**Not changed in Phase 1** (no Nostr event contract changes are in scope). Recorded here
for a separate PR.

`src/lib/services/groceryService.ts` publishes grocery lists as kind 30078 with
NIP-44 self-encrypted content, but adds every linked recipe as a **plaintext `a` tag**:

```
tags: [['d', 'grocery-<id>'], ['client', 'zap.cooking'], ['a', '30023:<author>:<slug>'], …]
```

Anyone who can read the user's relays (relay operators included) can see which recipes
the user is shopping for, and when, even though the list contents are encrypted. That
contradicts the My Kitchen privacy posture ("every personal object … readable by no one but
the user"). Planner (`plannerService.ts`) and pantry (`pantryService.ts`) already keep
recipe references inside the encrypted payload; grocery is the outlier.

**Proposed backward-compatible migration (separate PR):**

1. **Read both.** The decrypted payload gains an optional `recipeLinks: string[]`. Readers
   take the union of `payload.recipeLinks` and the legacy `a` tags, deduplicated. Ship
   this first, on web; Android/iOS have no grocery implementation yet (per
   `docs/my-kitchen-spec.md`), so there is no mobile reader to strand.
2. **Write encrypted only.** Once (1) is deployed, `saveGroceryList` writes `recipeLinks`
   into the encrypted payload and stops emitting `a` tags. Every subsequent save of an
   existing list republishes the replaceable event without the tags.
3. **Optional sweep.** On first load after (2), re-save any list that still carries `a`
   tags. That clears them from relays that honor replaceable-event replacement; relays or
   archives that kept old versions cannot be cleaned, which the release note should say.
4. Kind-5 deletions of grocery lists keep their `a` tag: it addresses the list event
   itself (`30078:<pubkey>:grocery-<id>`), not a recipe.

Tests: read path with tag-only, payload-only and mixed events; write path asserts no
`a` tags; a byte-parity fixture for the future Android port.
