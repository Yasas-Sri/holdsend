# Upgrading

What to change in your code when you move to a new release. Releases before 1.0 may break the API in a minor version; every such break is listed here with the edit it needs. From 1.0 on, breaking changes need a major version ([decision 0012](decisions/0012-api-record.md)), except in parts the changelog marks as outside the promise (the draft helpers may be one, see [decision 0015](decisions/0015-drafts-and-the-1.0-promise.md)).

## 0.2 to 0.3 (not released yet)

### Must change

- **Drafts: three fields of `DraftState` moved under `log`.** This affects you only if you read them from `readDraft` (`@holdsend/core/drafts`) or `readDraftState` (`@holdsend/server`). [Decision 0015](decisions/0015-drafts-and-the-1.0-promise.md).

  | 0.2 | 0.3 |
  | --- | --- |
  | `state.count` | `state.log.count` |
  | `state.repeats` | `state.log.repeats` |
  | `state.dangling` | `state.log.dangling` |

  `conflicted`, `heads`, `latest` and `unresolved` did not change. The new type of `state.log` is `DraftLogInfo`, exported from `@holdsend/core/drafts`. TypeScript reports every place to edit.

- **Drafts: the device helpers settled before 0.3.0** ([decision 0025](decisions/0025-drafts-api-before-0.3.md)). Only if you use `@holdsend/core/drafts`; TypeScript reports each place.

  | 0.2 | 0.3 |
  | --- | --- |
  | `resolveLinks(state, chosenId, seenIds)` | `resolveLinks(state, { chosenId, seenIds })`; `seenIds` is required |
  | `resolveLinks(state)` (closed every head) | `resolveLinks(state, { seenIds: idsThePersonSaw })` |
  | `editLinks(state)` (sat on `state.latest`) | `editLinks(state, { writtenOn: theUpdateTheTextCameFrom })`, `null` for a new draft |
  | `editLinks(state, { id, rev })` | `editLinks(state, { writtenOn: { id, baseRev } })`: the revision your unsent update was written on |
  | `state.ids.has(id)` (a `Set`) | `state.ids.includes(id)` (an array, so the state survives JSON) |
  | `readDraft(log)`, `ancestorsOf(log, head)` | `readDraft(log, draftId)`, `ancestorsOf(log, head, draftId)` |

  Three behaviours changed with them. `editLinks` sits on the update you name, never on `state.latest`: track what the edit box was filled from, or an edit typed while another device wrote will claim to contain that device's version. `resolveLinks` without `chosenId` sits on the newest open head the person saw, not on `state.latest` (a head that arrived after the screen was drawn was replaced as current). And for a version a person combined from several heads, pass the heads its text was made from, not every head drawn while they typed.

### Behaves differently (no code edit, but check)

These do not change any type, so TypeScript will not point at them.

- **`postgresSchema()` (`@holdsend/server`) must be sent whole.** The text now holds a `DO` block. If you or a migration tool split it on `;` and send one statement at a time, the split pieces fail. Send the whole string in one `query()` call, or copy it into one migration file. In return, running it at startup no longer locks the table when the column and indexes already exist, and two instances that start at once wait for each other instead of one failing. [Decision 0019](decisions/0019-schema-without-boot-locks.md).
- **`onBackgroundSync` (`@holdsend/web`) also rejects when the device went offline before or during the flush** and sendable items were left. In 0.2 that flush counted as done, so the browser dropped the sync and the items waited for the app's next flush. Now the browser may wake the service worker again, a few times at most. If your worker logs or reports a rejected sync as an error, expect more of them on bad connections. [Decision 0018](decisions/0018-offline-mid-flush.md).
- **`runBackgroundFlush` (`@holdsend/react-native`) returns `waiting` with `retryLater: true`** in the same case, including when the outbox was already offline at the start (0.2 said `done`). If you map the outcome to your background task library's result, check what you do with `waiting`.
- `FlushReport` has a new optional field, `deferredOffline: true`, set when the device went offline before or during the flush and sendable items were left. If your own code decides whether work remains from a flush report, read it too.
- **`createWebStore` (`@holdsend/web`) keeps the IndexedDB store when the disk is full but items are waiting in it.** In 0.2 it fell back to an empty memory store and hid them, and called `onFallback`; now `onFallback` is not called in that case. Its `isDurable()` is false, the waiting items are shown and can be removed, and sending them or writing new ones fails until there is room; show that error to the person.
- **`KeyValueStore` (`@holdsend/react-native`) refuses a settle that would grow the queue past a fifth over `maxBytes`** (1.8 MB by default) with `OutboxTooLargeError`, where 0.2 wrote it. Claims for sending are always written, so a full queue still drains; the refused attempt is taken over later with the same key. `lastError.message` is cut to 500 characters. Decision 0027.
- **`pgPoolTransaction` (`@holdsend/server`) always runs at READ COMMITTED and rejects a `COMMIT` that rolled back.** If your database or role default is REPEATABLE READ or SERIALIZABLE, transactions through it no longer use that default. If your `create` catches a failed statement and carries on, the request now fails (the write was never saved, though 0.2 answered as if it was); rethrow the error, or wrap the optional statement in a savepoint (`SAVEPOINT` and `ROLLBACK TO SAVEPOINT`). Decision 0028.
- **`giveUpAfterMs` counts only time when something tries to send.** Of a gap between two attempts with no answer, at most `giveUpAfterMs / 8` (3 hours by default) or the longest retry delay counts. An item that sat offline for days is no longer marked `"unreachable"` on its first failed try after reconnecting; a request that keeps failing while the app is open still gives up after about `giveUpAfterMs`, later when its tries are hours apart. [Decision 0031](decisions/0031-a-pause-is-not-silence.md).
- **`startAutoFlush` and `startNativeAutoFlush` clear the backoff of items with no answer when the connection comes back**, so those items go at once instead of after up to five minutes. Items the server answered (busy, 429, 5xx) keep their backoff. A failed clear goes to `onError`. [Decision 0030](decisions/0030-reconnect-clears-no-answer-backoff.md).

### May change (old code keeps working)

- `AutoFlusher` (`@holdsend/web`) and `NativeAutoFlusher` (`@holdsend/react-native`) are deprecated names for `FlushScheduler` from `@holdsend/core`. The shapes are the same. The old names stay until 2.0.

### New, nothing to change

- `item.lastAttempt` says why an item that left the device has no confirmed outcome yet (`no_answer`, `server_busy`, `refused`). If you wrote your own `Store`, save and return it unchanged, like the other fields the library keeps ([stored item format](protocol.md#the-stored-item-format)).
- `outbox.sendNow(owner)` for a "Send now" button.
- `outbox.reconnected(owner)` makes items whose attempts got no answer due at once; call it when the connection comes back if you run your own scheduler or a service worker (the auto-flush helpers call it for you).
- `item.noAnswerAt`, a bookkeeping field. If you wrote your own `Store`, save and return it unchanged.
- `PoolLike` (`@holdsend/server`), `Unsubscribe` (`@holdsend/react-native`) and `AttemptReason` (`@holdsend/core`, the type of `item.lastAttempt`) are exported, so you can name them.

Saved queues need no migration: 0.3 reads items stored by 0.2.

## 0.1 to 0.2

No changes needed for apps that do not use the new parts (emergency messages, drafts, the Android background flush). See the [changelog](../CHANGELOG.md).
