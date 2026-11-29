# HoldSend

**Write offline. Publish exactly once.**

HoldSend is a small open-source library for apps where people write things that must not be lost: posts, reports, field notes, messages. It keeps what a person writes on the device while there is no connection, and publishes it once when the connection returns. Not zero times. Not twice. Even when answers get lost, someone taps twice, two tabs are open, or the app is killed halfway through a send.

> **Status: early (0.2).** The core, the server store, and the web and React Native stores are published on npm (0.2.0) and tested, including a fault-injection suite and independent audits and reviews of every phase (see [docs/audits](docs/audits)). The API may change before 1.0, the emergency module is new in 0.2, the two-device draft helpers are early (finished for 0.3), and nothing here is ready for production. This README will say so until it is. See [docs/STATUS.md](docs/STATUS.md), and [before you ship](docs/production.md) for the checklist and what 1.0 still needs.

Docs: https://zyakuhq.github.io/holdsend/

Supported by an Emergent Ventures grant (Mercatus Center).

## Why

Networks fail at the worst moments: in a flood, at a protest, on a train, in a village with one bar of signal. Most apps handle this badly in one of two ways. They lose what you wrote, or they send it twice when the first answer never came back. HoldSend is built for the places where either mistake matters.

## What it does

| Promise | How |
| --- | --- |
| Nothing written is lost on close, force-close or reload | Items live in durable device storage. If storage is not durable (some private browsing modes), the app is told so it can warn the person. |
| Published exactly once | Every item gets one idempotency key for life. The server stores the key and the result in one transaction and answers a retry with the original. |
| No double sends across tabs or senders | Claims are taken inside one atomic storage update; a dead sender's claim expires and is taken over with the same key. |
| The truth about time | Each item carries when it was written. The server keeps that separately from when it arrived, and feeds keep ordering by arrival, so nobody can backdate a post. |
| People can see and cancel what is waiting | An outbox lists every item. Cancel works only while an item has never left the device, because after that it may already exist on the server. |
| Old items ask first | Anything written more than 30 days ago waits for the person to press Send, and then goes with its same key. |

## Packages

| Package | What | State |
| --- | --- | --- |
| [`@holdsend/core`](packages/core) | Outbox state machine, keys, written-time rules, wire protocol, flush scheduler. No runtime dependencies. | 0.2.0 on npm. Unit tests and a fault-injection suite on Node 20 and later. |
| [`@holdsend/server`](packages/server) | Idempotency store for Postgres and memory, and a framework-agnostic request handler | 0.2.0 on npm. The key and the result are written in one transaction and a retry gets the original answer; tested against a real Postgres server in CI, including races on the same key. |
| [`@holdsend/web`](packages/web) | IndexedDB store, one sender across tabs, auto-flush, Background Sync helpers | 0.2.0 on npm. Browser tests run in Chromium only; Safari and Firefox are not tested in CI. |
| [`@holdsend/react-native`](packages/react-native) | AsyncStorage and MMKV store, auto-flush wired to NetInfo and AppState | 0.2.0 on npm. Unit tests, the Expo example's web build in a browser, and the Android background task on an emulator in CI (unreleased). Not yet run on a real phone. |
| Emergency module (`@holdsend/core/emergency`) | Its own queue, the first message sent by itself and later ones on the person's say-so, repeated taps as one message, background sending where possible, SMS hand-off ([guide](docs/emergency.md)) | New in 0.2 |

How it is tested: [docs/testing.md](docs/testing.md).

## Try it in a minute

A notes app that works in airplane mode and publishes each note once, even when the server's answer is lost or two tabs send together:

```sh
git clone https://github.com/zyakuhq/holdsend && cd holdsend
npm install && npm run build
npm start --workspace holdsend-example-notes   # then open http://localhost:3000
```

See [examples/notes](examples/notes) for what to try and where each part lives, [examples/react](examples/react) for the same app in React with copyable hooks (`npm start --workspace holdsend-example-react`), and [examples/expo](examples/expo) for the same app on Android and iOS. The same scenarios run in a real browser on every pull request.

## A first look at the core

```sh
npm install @holdsend/core   # and @holdsend/server, @holdsend/web or @holdsend/react-native
```

The packages are ESM and need Node 20 or later. `require()` works on Node 20.19 or later and 22.12 or later.

```ts
import { MemoryStore, Outbox, classifyResponse } from "@holdsend/core";

const outbox = new Outbox<{ text: string }>({
  store: new MemoryStore(), // platform packages will provide durable stores
  async send(item, { headers, signal }) {
    const res = await fetch("/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(item.payload),
      redirect: "error", // a redirect is not your server's answer (see protocol.md)
      signal, // an attempt abandoned after its timeout is really cancelled
    });
    const body = await res.json().catch(() => ({}));
    return classifyResponse(res.status, body.code);
  },
});

await outbox.add("post.create", { text: "Bridge on 4th street is flooded" });
await outbox.flush(); // call again whenever the connection comes back
```

The wire contract is short and documented in [docs/protocol.md](docs/protocol.md).

## Honest limits

- Exactly once needs the server's help. HoldSend's client gives every item one key for life; the server must store that key and its result together. `@holdsend/server` does this for Postgres.
- One case can still publish twice, and HoldSend tells you when it might: if the server refuses a key because it holds a *different* request (for example an earlier version of the same post), a person's "Try again" sends with a new key and `retry()` reports `newKey: true`. Ask before sending in that case.
- A person's device clock decides the written time. The server bounds it (no more than two minutes ahead, no more than 30 days back) and only ever shows it, never sorts by it. On the device, an item whose written time is later than now (the clock was set back since) asks a person before it is sent, because its real age is unknown.
- Background sending after the app closes depends on the platform. Some browsers can do it; iOS cannot do it for web apps today. HoldSend will tell the app which case it is in, so it can tell the person the truth.
- Emergency features in this library are a delivery aid, not an emergency service.

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Decisions and their reasons are recorded in [docs/decisions](docs/decisions).

## Sponsors

HoldSend is free and open source. If your app depends on it, you can [sponsor its maintenance on GitHub](https://github.com/sponsors/zyakuhq).

Backer, Team and Company sponsors are listed here.

## Licence

[Apache-2.0](LICENSE). Copyright 2026 Zyaku Inc. and HoldSend contributors.
