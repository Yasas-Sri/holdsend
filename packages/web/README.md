# @holdsend/web

[HoldSend](https://github.com/zyakuhq/holdsend) for browsers.

> Early: 0.2 is the current release line. The API may change before 1.0, and it is not ready for production yet.

ESM only. Load it with `import` on Node 20 or later, in browsers and in React Native. `require()` also works on Node 20.19 or later and 22.12 or later; on older Node, use `import()`.

## What is in it

- **`IndexedDbStore`**: the outbox kept in IndexedDB, so it survives closing the tab, a crash or a reload. Every change is one readwrite transaction, which IndexedDB runs one at a time across all tabs, so two tabs can never overwrite each other. If the browser closes the connection (iOS Safari does after backgrounding), the store reopens it.
- **`createWebStore()`**: IndexedDB when it works (after one retry), otherwise an in-memory store that reports `isDurable() === false`, so you can tell the person their draft only lasts while the tab is open. One exception: when the disk is full and items are already waiting in IndexedDB, it keeps that store so they stay visible; `isDurable()` is false there too, but new writes and sends fail until there is room, so show the error from `add()` instead of the tab warning. Pass `onFallback` to log why. Two limits no page can detect: a private window usually reports `true` (its storage lasts until the window closes), and Safari may clear a site's storage after about a week without a visit.
- **`SenderLock`**: one tab sends at a time (Web Locks, with a localStorage lease for older Safari). Correctness does not depend on it; it avoids sending the same request from two tabs.
- **`startAutoFlush()`**: sends when the connection comes back or the tab becomes visible, and backs off while items keep failing. With more than one outbox on a page, give each its own lock: `startAutoFlush(outbox, { lock: new SenderLock({ name: "my-outbox-sender" }) })`.
- **`requestBackgroundSync()` / `onBackgroundSync()`**: sending after the tab closes, where the browser supports it.

## Use it

```ts
import { Outbox, classifyResponse } from "@holdsend/core";
import { createWebStore, startAutoFlush } from "@holdsend/web";

const store = await createWebStore({ name: "my-app-outbox" });
// Not durable: memory only, or a full disk with items still waiting (then add() fails).
if (!(await store.isDurable())) showWarning("Drafts may not be saved on this device.");

const outbox = new Outbox({
  store,
  // Stop a flush when the connection drops, instead of trying (and failing) every item left in it.
  isOnline: () => navigator.onLine !== false,
  async send(item, { headers, signal }) {
    const res = await fetch("/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(item.payload),
      redirect: "error", // a redirect is not your server's answer
      signal, // an attempt abandoned after its timeout is really cancelled
    });
    const body = await res.json().catch(() => ({}));
    return classifyResponse(res.status, body.code);
  },
});

const flusher = startAutoFlush(outbox, { owner: currentUser.id });

async function publish(text: string) {
  await outbox.add("post.create", { text }, { owner: currentUser.id });
  flusher.kick();
}
```

## Background sending, honestly

Only Chromium browsers implement Background Sync. Safari (including every browser on iOS) and Firefox do not. `requestBackgroundSync()` returns `"background"` only after a registration actually succeeded, and `"open_app"` otherwise. Show the person which one they got when they press Send. For urgent messages on `"open_app"` devices, offer another route, such as SMS.

In the service worker, `onBackgroundSync(event, flush)` rejects when the flush left items waiting (including when the device went offline partway through), so the browser wakes the worker again later instead of treating the sync as done. The browser only does this a few times (Chrome: about three, with growing gaps; `event.lastChance` is true on the last one) and then drops the sync. So register again with `requestBackgroundSync()` whenever the app opens or comes back online with items still waiting, and do not tell the person a message will go "in the background" once the last chance has passed. The worker has no session of its own: when the person signs in, keep their owner id (and whatever your `send` needs to authenticate) in IndexedDB for the worker to read.

The browser fires the sync when the connection returns, but the worker's flush still waits out the backoff of items whose attempts got no answer (up to five minutes), and a flush that sends nothing uses up one of the browser's few retries. Call `outbox.reconnected(owner)` first, as `startAutoFlush` does on `online`:

```ts
self.addEventListener("sync", (event) =>
  onBackgroundSync(event, async () => {
    const owner = await readSignedInOwner();
    await outbox.reconnected(owner).catch(() => undefined); // a store error must not stop the flush
    return outbox.flush(owner);
  }));
```

Items the server answered (busy, 429, 5xx) keep their backoff, and the same key is used, so nothing can be sent twice. A sync also fires at once when you register it while online, so register on open and on `online` as above, not after every flush that leaves items waiting: each registration would then retry those items without their backoff. Registering on open or on `online` adds no extra attempts, since `startAutoFlush` already clears the same backoff on `online`.

## Licence

Apache-2.0
