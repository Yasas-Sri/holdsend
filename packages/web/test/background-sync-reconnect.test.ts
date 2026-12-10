// Decision 0032: the service worker's flush should call reconnected() first.
import { describe, expect, it } from "vitest";
import { MemoryStore, Outbox, type OutboxItem } from "@holdsend/core";
import { onBackgroundSync } from "../src/index.js";

type Payload = { text: string };
const T0 = 1_700_000_000_000;

// Waiting out the longest default backoff, as after several failed attempts (for server_busy, several 5xx answers).
function backingOff(key: string, lastAttempt: "no_answer" | "server_busy"): OutboxItem<Payload> {
  return {
    key, kind: "post.create", payload: { text: key }, writtenAt: T0, state: "waiting", attempts: lastAttempt === "no_answer" ? 0 : 1, touched: true,
    lastAttempt, failures: 7, retryAt: T0 + 300_000, owner: "person",
    ...(lastAttempt === "no_answer" ? { noAnswerSince: T0 - 240_000, noAnswerAt: T0 - 1000 } : {}),
  };
}

function setUp() {
  const store = new MemoryStore<Payload>([backingOff("no-answer", "no_answer"), backingOff("server-5xx", "server_busy")]);
  const sent: string[] = [];
  const outbox = new Outbox<Payload>({
    store,
    now: () => T0 + 1000,
    policy: { claimRenewMs: 0 },
    send: async (item) => { sent.push(item.key); return { type: "sent" }; },
  });
  return { store, sent, outbox };
}

function sync(flush: () => Promise<unknown>): Promise<unknown> {
  let waited!: Promise<unknown>;
  expect(onBackgroundSync({ tag: "holdsend", waitUntil: (promise) => { waited = promise; } }, flush)).toBe(true);
  return waited;
}

describe("a background sync after the connection returns", () => {
  it("with a plain flush, leaves an item with no answer in its backoff and spends the browser's retry", async () => {
    const { sent, outbox } = setUp();
    await expect(sync(() => outbox.flush("person"))).rejects.toThrow(/still waiting/);
    expect(sent).toEqual([]);
  });

  it("with reconnected() first, as documented, sends that item once and leaves the server's backoff alone", async () => {
    const { store, sent, outbox } = setUp();
    await expect(sync(async () => {
      await outbox.reconnected("person").catch(() => undefined);
      return outbox.flush("person");
    })).rejects.toThrow(/still waiting/); // the busy item still waits, so the browser should come back
    expect(sent).toEqual(["no-answer"]);
    const left = await store.read();
    expect(left.map((i) => [i.key, i.retryAt])).toEqual([["server-5xx", T0 + 300_000]]);
  });

  // Documents the pattern: its .catch keeps the flush going when the store fails.
  it("still flushes when reconnected() fails", async () => {
    const { sent, outbox } = setUp();
    const added = await outbox.add("post.create", { text: "new" }, { owner: "person" });
    outbox.reconnected = async () => { throw new Error("the store failed"); };
    await expect(sync(async () => {
      await outbox.reconnected("person").catch(() => undefined);
      return outbox.flush("person");
    })).rejects.toThrow(/still waiting/);
    expect(sent).toEqual([added.key]);
  });
});
