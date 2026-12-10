# 0032: Background senders and reconnect

Date: 2026-12-10. Status: accepted.

## Context

Decision 0030 added `outbox.reconnected(owner)`: when the connection comes back, items whose attempts got no answer are due again at once instead of waiting out a backoff of up to five minutes. The auto-flush helpers call it. Its Limits left one point open: the background senders, `onBackgroundSync` (web) and `runBackgroundFlush` (React Native), do not.

## Web: the service worker `sync` event

The browser fires a sync when the connection returns. The worker's flush then skips an item still inside its no-answer backoff, the report says work remains, `onBackgroundSync` rejects, and the browser tries again later. The browser tries only a few times (Chrome: about three, with growing gaps), so one of them is spent without trying the item.

`onBackgroundSync(event, flush)` takes a function, not an outbox, so it cannot call `reconnected()` itself without a new parameter. Before the API freeze we prefer documentation over a new option: the doc comment and the web README now show the worker's flush calling `outbox.reconnected(owner)` first, with a `.catch` so a store error does not stop the flush (the auto-flush helpers do the same).

A test in `packages/web/test/background-sync-reconnect.test.ts` pins both halves: with a plain flush, a sync leaves an item with no answer untried and rejects; with the documented pattern, the item is sent once with its own key and an item the server answered with a 5xx keeps its backoff. The third test only documents that the `.catch` in the pattern keeps the flush going.

Limit: a sync also fires at once when it is registered while online, and the documented pattern then clears the no-answer backoff. An app that registers after every flush that leaves items waiting would retry those items without their backoff. The README says to register on open and on `online`, as it already advised.

## React Native: `runBackgroundFlush`

Same advice, in the README and the doc comment: call `reconnected()` before `runBackgroundFlush`. Android spaces the task 15 minutes or more from its own last run, not from the last attempt: an attempt the open app made just before going to the background can leave a backoff of up to five minutes, and the task would skip that item. `expo-background-task` only runs with a connection. The helper keeps its signature; adding the call inside it would change what it does at the API freeze for little gain. Found by the review of this change (a first draft said no call was needed).

## Size

No package behaviour changed (two doc comments only); the core budget (4 bytes left) is untouched.
