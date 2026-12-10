# @holdsend/react-native

[HoldSend](https://github.com/zyakuhq/holdsend) for React Native.

> Early: 0.2 is the current release line. The API may change before 1.0, and it is not ready for production yet.

ESM only. Load it with `import` on Node 20 or later, in browsers and in React Native. `require()` also works on Node 20.19 or later and 22.12 or later; on older Node, use `import()`.

## What is in it

- **`KeyValueStore`**: the outbox over AsyncStorage or MMKV (`fromMmkv(mmkv)`). The whole queue is saved in one write, and updates take turns, even across two store instances on the same key, within one JavaScript runtime. Nothing coordinates writes to the same key from another runtime (native code, or a second JavaScript context), so read and write the outbox only from the app's own JavaScript. A failed read or corrupt data makes the update fail; it never "starts fresh" over what the person wrote.
- **`startNativeAutoFlush()`**: sends when the network comes back, when the app returns to the foreground, and on a backoff while items keep failing. You pass the NetInfo and AppState subscriptions, so HoldSend adds no native dependency.
- **`runBackgroundFlush()`** (new in 0.2): one flush with a time limit, for the callback of an Android background task. It says whether an earlier run would help.

## Use it

```ts
import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import { AppState } from "react-native";
import { Outbox, classifyResponse } from "@holdsend/core";
import { KeyValueStore, startNativeAutoFlush } from "@holdsend/react-native";

const outbox = new Outbox({
  store: new KeyValueStore(AsyncStorage),
  async send(item, { headers, signal }) {
    const res = await fetch("https://example.com/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(item.payload),
      redirect: "error", // a redirect is not your server's answer; see the note below
      signal, // an attempt abandoned after its timeout is really cancelled
    });
    const body = await res.json().catch(() => ({}));
    return classifyResponse(res.status, body.code);
  },
});

const flusher = startNativeAutoFlush(outbox, {
  owner: user.id,
  onConnectivityChange: (cb) => NetInfo.addEventListener((s) => cb(Boolean(s.isConnected))),
  onForeground: (cb) => AppState.addEventListener("change", (s) => s === "active" && cb()).remove,
});
```

Give the outbox an `isOnline` too (for example a flag kept by the same NetInfo listener). Without one, a flush that loses the connection partway tries every item left in it; each fails with no answer and gets a retry delay (`startNativeAutoFlush` clears that delay when the connection comes back). With one, the flush stops, the items it did not reach are untouched, and they go on the next flush once the connection is back (at once when the reconnect kicks the flusher, otherwise within a minute).

A `2xx` marks the item sent, so it must come from your server. `fetch` follows redirects by default, and a redirect to a sign-in or Wi-Fi login page ends in a `200` that would mark the item sent though your server never saw it. `redirect: "error"` stops that where `fetch` supports it. React Native's `fetch` may follow redirects whatever this option says, so also serve the outbox's endpoints without redirects (answer an expired login with `401`, not a redirect) and use HTTPS. See [protocol.md](../../docs/protocol.md#redirects).

## Size limit

The queue is stored as one value. Android's AsyncStorage cannot read back a value much over 2 MB, and an unreadable queue would lock the person out of everything in it, so `KeyValueStore` refuses (with `OutboxTooLargeError`) to add an item that would make the queue larger than 1.5 MB, and nothing is lost. Sending and settling items already waiting can still go through, since a full outbox must be able to drain; they record a few fields per attempt (error messages are cut to 500 characters), and past 1.8 MB (a fifth over the limit) only claims for sending may grow the queue, so it still drains: a failed attempt whose record would grow it further is not written, and the item is tried again later with the same key. Cancelling or discarding items makes room. Keep photos and files out of payloads: save them to the file system and queue a reference. With MMKV, which has no such limit, pass `{ maxBytes: Infinity }` or a higher limit.

## Sending while the app is closed

iOS gives apps no reliable way to run when the connection returns. On iOS, what is waiting is sent the next time the app is open with a connection, and people should be told so. Android can run a background task, and `runBackgroundFlush(outbox, { owner, budgetMs })` is the helper for its callback. HoldSend adds no background library; you register the task with the one you chose (for example `expo-background-task`) and map the answer:

```ts
TaskManager.defineTask(TASK, async () => {
  const owner = await loadOwner();
  await outbox.reconnected(owner).catch(() => undefined); // see below
  const result = await runBackgroundFlush(outbox, { owner });
  return result.outcome === "failed" ? BackgroundTask.BackgroundTaskResult.Failed : BackgroundTask.BackgroundTaskResult.Success;
});
```

`retryLater` says whether an earlier run would help. Use it only if your library can act on it: `expo-background-task` (checked in its Android source, version 58) ignores the task's return value and schedules the next run the same way, and only runs with a connection. If your outbox has an `isOnline` check that says offline (at the start or partway through) while items could be sent, the result is `waiting` with `retryLater: true`. The [Expo example](../../examples/expo) registers such a task on Android.

`runBackgroundFlush` does not call `outbox.reconnected(owner)`; call it yourself first. Android runs the task 15 minutes or more after its last run, but an attempt the open app made just before it went to the background may have set a backoff of up to five minutes, and the task would then skip that item. `expo-background-task` only runs with a connection, so clearing that backoff is right there:

```ts
const owner = await loadOwner();
await outbox.reconnected(owner).catch(() => undefined); // a store error must not stop the flush
const result = await runBackgroundFlush(outbox, { owner });
```

Items the server answered keep their backoff, and the same key is used, so nothing is sent twice (decision 0032).

Limits to tell people about: the system decides if and when the task runs (usually 15 minutes or more apart, less on a low battery), and it may stop the task early. If it stops one mid-send, nothing is lost or sent twice: the item's claim goes stale and the next flush sends it again with the same key. Unit tests use a fake outbox. CI also runs the [Expo example](../../examples/expo) on an Android 14 emulator: a note waits while the server is unreachable, the app's process is killed, the job is forced, and the note is published once by a process started with no screen. That shows the task sends what is waiting when it runs; it does not show how often Android runs it, and it has not run on a real Android phone yet. With `expo-background-task` and R8 (on by default in Expo's template), check a release build: the example needed a keep rule for WorkManager's database, see its `plugins/keep-work-database.js`. Do not promise "sent while the app is closed" in your own screens.

## Licence

Apache-2.0
