# Cooking preferences sync format (draft)

**Draft: the format can still change.** It becomes final once every relay the website uses has
stored, returned and replaced a full-size record. `nos.lol` hasn't been tested yet, and
`relay.nostr.net` not through the website's own code. Sync is off (`PUBLIC_COOKING_SYNC_ENABLED`).

Shared by web (`src/lib/cookingSync/`, `src/lib/services/cookingSyncService.ts`), Android and
iPhone. Change it in all three, together with the shared examples.

## Event

| Field   | Value                                                                               |
| ------- | ----------------------------------------------------------------------------------- |
| kind    | `30078`                                                                             |
| tags    | `["d", "zapcooking-cooking-profile"]` and `["client", "Zap Cooking"]`, nothing else |
| content | JSON, NIP-44, encrypted to the author. Never NIP-04                                 |
| relays  | the cook's write relays, or the app's when they have none, as for meal plans        |

```json
{
  "schemaVersion": 1,
  "forgets": ["9f2c41d07a3be815"],
  "stops": [],
  "markersSince": 0,
  "autoMemory": { "value": "off", "at": 1798000200 },
  "fields": {
    "householdServings": { "value": 4, "at": 1798000000, "source": "preferences" },
    "weeknightMaxMinutes": { "removed": true, "at": 1798000100 }
  },
  "favorites": {
    "30023:<pubkey>:<d>": { "hash": "<recipe text hash>", "on": "2026-12-21", "at": 1798000300 },
    "30023:<pubkey>:<other d>": { "removed": true, "at": 1798000400, "saved": 1798000420 }
  }
}
```

- `forgets`, `stops`: one random id (16 hex characters) for each time the cook forgot everything, or
  stopped sync on every device. Ids are only ever added.
- `saved`: `created_at` of the save that put a favorite's removal marker in the record.
- `markersSince`: the latest `saved` among the markers dropped so far.
- Dates are seconds. The nutrition goal, "Swaps I always make" and permission to share with AI never
  sync.

## Text

Records are written, measured and compared as one text: JSON with keys sorted by their UTF-8 bytes,
no spaces, and only `"`, `\` and control characters escaped. `/` isn't escaped.

A record holds at most **40,000 bytes** of that text (`COOKING_SYNC_MAX_BYTES`, the only place it's
set).

## Rules

**Which items win**

1. Each item is merged by itself. The later `at` wins, as written: a date that's read is never
   corrected.
2. A change is dated the later of now and one second after the version it replaces.
3. With equal dates, a removal wins. Otherwise the item whose text sorts later, by UTF-8 bytes, wins.
   Two removals with one date: the record's is kept, with its `saved`.
4. Missing never means removed.

**Forgetting and stopping**

5. Each device keeps both lists. Its items belong to the lists it had when they were saved.
6. On every read, even of an older record or a newer app's, ids the device doesn't have are added. A
   new id in `forgets` drops all its items, whatever their dates, and clears everything "Forget
   everything" clears on that device, also what doesn't sync. A new id in `stops` turns sync off
   and keeps them.
7. A record's items are merged only if its lists now match the device's.
8. A device that has ever synced does this each time it opens, even with sync off. It then saves only
   if the record misses an id, with no items. If the cook turned sync off on that device, a forget
   elsewhere doesn't clear it. The same record is never decrypted twice.
9. Forgetting clears the device and adds an id. Stopping adds an id. Both are stored at once and sent
   when possible. A deletion request names the replaced version by id, never by address. Where sync is
   off, the cook can also forget on that device only: no id is added, and nothing is sent. The app asks
   first on any device that has ever synced.
10. Turning sync on takes the record's lists. A device that was stopped applies rule 6 first.
11. Automatic memory survives a forget and a stop. "Off" wins when dates are equal, and on either side
    when a device joins.

**Removal markers**

12. Markers for preferences are never dropped. Those for favorites are, 180 days after `saved`, and
    only for age.
13. A marker the record misses goes back with a new `saved`, unless it's over 180 days old, `saved` no
    later than `markersSince`, and its favorite isn't in the record.
14. If the last record a device merged is older than `markersSince`, it asks before adding favorites
    the record doesn't have. Leaving one out counts as removing it.

**Reading**

15. Records with a bad signature are dropped.
16. A failed read is never "empty": nothing is changed or saved.
17. Items are never merged from a record older than one already seen. Its ids still count.
18. Bad values are dropped without dropping the rest. Nothing is rounded.

**Saving**

19. If what would be saved is what was read, nothing is saved.
20. `created_at` is the latest of now, every date in the record, and one second after the newest
    version read.
21. Nothing is saved while the clock is over five minutes ahead of our server's, or can't be checked,
    except forgets and stops: those carry only the lists and automatic memory. An unsent change dated
    in the future is dated again once the time is known.
22. When relays refuse a record because it is dated in the future, this device's clock isn't blamed.
23. Markers go in first, then favorites already in the record, then the others; within each, latest
    `at`, latest `on`, then address. One that doesn't fit is skipped and stays on the device, and the
    record's marker for it stays. If the markers alone don't fit, sync stops everywhere.
24. `dietaryGoal` is never saved, and is ignored if it's there. Anything else unknown is kept, until a
    forget or a stop.

**Turning on, and records that can't be opened**

25. Every item gets a new date when the cook confirms. Old markers are discarded, both directions are
    shown first, and the cook picks one of two different values.
26. Forgetting and stopping also work when the record can't be opened or a newer app made it. If its
    automatic memory setting can't be read, "off" is saved.
27. Replacing a record that can't be opened adds an id to `stops`: other devices keep theirs and ask.
    Only one that was decrypted and makes no sense may be replaced, never one the signer didn't
    unlock, and only if it's still the newest when saving. Where sync is off, the cook is first told to
    do it on a device that syncs. Otherwise this device's items get new dates, automatic memory counts
    as off, and sync goes on.
28. A record with a higher `schemaVersion` is otherwise read-only.

## Shared examples

`src/test/fixtures/cooking-sync.vectors.json`, a draft until the format is final. Then its sha256 goes
here, and Android and iPhone keep identical copies.
