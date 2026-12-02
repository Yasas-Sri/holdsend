# 0027: Storage that fails or lies

Date: 2026-12-02. Status: accepted.

## Context

The final audit brief names storage that fails or lies as a place to look hardest: an IndexedDB connection closed by the browser, quota errors, a private window, AsyncStorage values that are cut off or not JSON, and a queue near the 1.5 MB limit. Before the audit, a separate agent read `IndexedDbStore`, `createWebStore`, `KeyValueStore`, how the outbox reacts when a store fails, and the client store contract checks. It found four problems, each with a test that fails on the code before this change. Nothing it found loses an item or sends one twice.

1. **The 1.5 MB limit could be passed by a lot (`KeyValueStore`).** Over the limit, an update that adds no item may grow the queue by up to 4 KB, so a full outbox can still send and settle. The rule looked at one update at a time. A settle records the error message, which was stored whole, so 290 items of about 5 KB whose sends each failed with a 3.8 KB error page grew the stored queue to 2.6 MB in one flush, past the size Android's AsyncStorage can read back. The limit exists to prevent exactly that lock-out.
2. **A full disk hid waiting items on the web (`createWebStore`).** The database opened and read, but the durability probe's write failed with a quota error, so `createWebStore` returned an empty `MemoryStore`. The items already in IndexedDB were neither shown nor sent that session. The third audit's finding B6 was about the same outcome from another cause.
3. **The schema version comment promised what IndexedDB does not do.** It said a later release may bump `VERSION` and an older tab "closes its connection and reopens on next use". IndexedDB refuses to open a database at a lower version than the one it is at (`VersionError`), so every read and write in the older tab would fail until a reload.
4. **The store contract passed a store that swallows a failed save.** Neither the `Store` doc comment nor the checks said `update` must reject when its save fails. A store that caught its own write error and resolved anyway passed all nine checks, and with it `Outbox.add` resolves while nothing was saved.

## Choice

1. The core cuts `lastError.message` to 500 characters when it records it. `KeyValueStore` has a hard ceiling at a fifth over `maxBytes` (1.8 MB by default): no update that grows the queue past it is written, while one that shrinks it always is. Adds are still refused over `maxBytes`, as before. Past the ceiling, a claim or settle that would grow the queue fails with `OutboxTooLargeError`; the item stays where it was (a dead claim is taken over later with the same key), and cancelling or discarding items makes room. With messages cut, reaching the ceiling takes a very long queue, which docs/low-end.md already advises against.
2. When IndexedDB opens and reads but the probe write fails, `createWebStore` keeps the IndexedDB store if items are waiting in it, so they are shown and can be sent or removed; its `isDurable()` is false, so the app warns. With nothing waiting it falls back to memory as before, and calls `onFallback`.
3. The policy is now: never bump `VERSION`. New data goes into the existing object stores (`meta` takes any key). A test pins the version at 1.
4. The `Store` doc comment says `update` rejects when its save fails. `StoreHarness` has an optional `failNextWrite()`, and a tenth check, "a save that fails rejects update and saves nothing", uses it. It runs against `IndexedDbStore` (a put that aborts its transaction, as a quota error at commit does) and both `KeyValueStore` fakes; a new broken store that swallows the failure shows the check can fail. `MemoryStore` cannot fail to save, so its harness leaves the hook out. An app's own harness that leaves it out keeps passing.

Core grew by a few bytes and stays inside its budget (decision 0014).

## Checked and found correct

The reviewer also tested these, and they held: a save that fails after the server confirmed an item leaves it `sending`, it is taken over after `staleClaimMs` and sent again with the same key, which is a replay; the same on the last allowed attempt shows `stuck` and Try again keeps the key; a failed claim or settle loses nothing. `KeyValueStore` never overwrites a value it cannot read (not JSON, not a list, a failed read), keeps the stored text off enumerable error properties, shares one update chain per backend and key, and keeps working after a failed write. `IndexedDbStore` reopens a connection the browser closed, ignores a late close event from an old connection, writes only changed rows in one transaction, and rejects on an abort or a quota error at commit. Both stores probe durability with a write and a read back; private windows are documented as undetectable.
