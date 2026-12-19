# Grocery List Format (release 1)

Shared by web (`src/lib/services/groceryService.ts`, `src/lib/grocery/`) and Android
(`GroceryEvents.kt`, `GroceryMutations.kt`). Change it in both, together with the fixtures. iOS
grocery lists aren't built yet. They will follow this format too, except that iOS never writes the
`a` tags.

## Event

| Field | Value |
|---|---|
| kind | `30078` |
| d-tag | `grocery-{listId}` |
| other tags | `['client', 'Zap Cooking']`, and on web and Android one `['a', link]` per recipe link until release 2 |
| content | NIP-44 JSON, encrypted to the author |

The `a` tags are visible to anyone, so they reveal which recipes a list uses. Release 1 also saves
the links inside the encrypted content, as `recipeLinks`. Release 2 stops writing the tags. It can
only start once few people still use an app that reads links from the tags.

iOS never writes the tags, in any release. It still reads them under rule 1, so saving an older list
on iOS moves its links into `recipeLinks` and drops the tags. Android versions from before
`recipeLinks` support ([#341](https://github.com/zapcooking/zap_cooking_android/pull/341)) read links
only from the tags, so they won't show recipe links on a list last saved on iOS.

## Rules

1. **Reading links.** Use the first that exists: `recipeLinks` in the content, if it's a list (an
   empty list means no links); the `a` tags; the distinct `recipeId`s on the items. Skip entries
   that aren't `30023:` addresses.
2. **Writing links.** Always write `recipeLinks`, even when empty. Until release 2, web and Android
   also write matching `a` tags. iOS never does.
3. **Keep what you don't recognize**, on the list, on each item (matched by `id`) and on each
   source. Deleting an item deletes its extra fields.
4. **Support `recipeLinks` before rule 3.** An app that kept the field without updating it would
   save an out-of-date copy that wins under rule 1.
5. **An edited name or amount belongs to the cook.** An app that can't recalculate sources sets
   `origin` to `"manual"`, removes `sources`, `unit` and `normalizedName`, and keeps `recipeId`.
   Changing only the category or the check mark changes none of these.
6. **Each save is dated later than the version it replaces**, in both `created_at` and `updatedAt`. A
   deletion is dated no earlier than the version it deletes.

**Items with a `recipeId` but no `sources`** come from older Android versions. Adding a recipe or
opening a week's list on web never recalculates, merges or removes them, and keeps their link.
Generating the week's list again replaces them with the plan's amounts.

## Fixtures

`src/test/fixtures/grocery-list.vectors.json`, sha256
`e95d042007ca6f2f81638b4aa30ed16149336a9df915505504a3d4ef3724001c`. Android keeps an identical copy
and checks the same hash. `release2` is skipped until that release.
