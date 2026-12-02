// Review of storage that fails or lies, 2026-12-02 (decision 0027).
import { describe, expect, it } from "vitest";
import { Outbox } from "@holdsend/core";
import { KeyValueStore, OutboxTooLargeError, type AsyncKeyValue } from "../src/index.js";

function memoryStorage(): { storage: AsyncKeyValue; data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    storage: {
      getItem: async (k) => data.get(k) ?? null,
      setItem: async (k, v) => void data.set(k, v),
      removeItem: async (k) => void data.delete(k),
    },
  };
}

describe("the KeyValueStore size limit holds over many settles", () => {
  it("a full queue whose sends all fail with long errors stays under the hard ceiling, and keeps every item", async () => {
    const { storage, data } = memoryStorage();
    let n = 0;
    const outbox = new Outbox<{ text: string }>({
      store: new KeyValueStore(storage),
      newKey: () => `synthetic-key-${String((n += 1)).padStart(6, "0")}`,
      // A proxy's error page passed on as the message, about 3.8 KB.
      send: async () => {
        throw new Error("x".repeat(3_800));
      },
    });
    for (let i = 0; i < 290; i += 1) await outbox.add("note", { text: "p".repeat(5_000) });
    expect(Buffer.byteLength(data.get("holdsend:outbox")!, "utf8")).toBeLessThan(1_500_000);
    await outbox.flush();
    const stored = data.get("holdsend:outbox")!;
    expect(Buffer.byteLength(stored, "utf8")).toBeLessThanOrEqual(1_800_000);
    const items = JSON.parse(stored) as { lastError?: { message: string } }[];
    expect(items).toHaveLength(290);
    for (const item of items) expect(item.lastError?.message.length ?? 0).toBeLessThanOrEqual(500);
  });

  it("past the ceiling an update that grows the queue is refused, one that shrinks it is written", async () => {
    const { storage, data } = memoryStorage();
    const store = new KeyValueStore<{ text: string }>(storage, { maxBytes: 10_000 });
    const item = (key: string, text: string) => ({ key, kind: "note", payload: { text }, writtenAt: 1_700_000_000_000, state: "waiting" as const, attempts: 0, touched: false });
    await store.update((items) => void items.push(item("synthetic-a", "a".repeat(9_000))));
    // Grows by less than the settle slack, but past 1.2 x maxBytes: refused.
    await expect(
      store.update((items) => {
        items[0]!.lastError = { message: "e".repeat(3_000) };
      }),
    ).rejects.toBeInstanceOf(OutboxTooLargeError);
    // Under the ceiling, a settle-sized growth still goes through.
    await store.update((items) => {
      items[0]!.lastError = { message: "e".repeat(2_000) };
    });
    expect(JSON.parse(data.get("holdsend:outbox")!)[0].lastError.message).toHaveLength(2_000);
    // Shrinking always goes through.
    await store.update((items) => {
      delete items[0]!.lastError;
    });
    expect(JSON.parse(data.get("holdsend:outbox")!)[0].lastError).toBeUndefined();
  });
});

describe("a queue past the hard ceiling still drains (second review)", () => {
  it("drains once the server is back after an outage carried it past the ceiling", async () => {
    const { storage, data } = memoryStorage();
    let now = 1_800_000_000_000;
    let up = false;
    let n = 0;
    const outbox = new Outbox<{ text: string }>({
      store: new KeyValueStore(storage, { maxBytes: 20_000 }),
      now: () => now,
      newKey: () => `synthetic-key-${(n += 1)}`,
      policy: { retryDelaysMs: [1], maxAttempts: 1000 },
      send: async () => (up ? { type: "sent" as const } : { type: "retry" as const, error: { message: "Service Unavailable: upstream timed out" } }),
    });
    await expect(
      (async () => {
        for (;;) await outbox.add("note", { text: "p".repeat(100) });
      })(),
    ).rejects.toBeInstanceOf(OutboxTooLargeError);
    for (let i = 0; i < 40; i += 1) {
      now += 10 * 60_000;
      await outbox.flush().catch(() => undefined);
    }
    expect(Buffer.byteLength(data.get("holdsend:outbox")!, "utf8")).toBeGreaterThan(20_000 * 1.2 - 400);
    up = true;
    for (let i = 0; i < 20 && JSON.parse(data.get("holdsend:outbox")!).length > 0; i += 1) {
      now += 10 * 60_000;
      await outbox.flush().catch(() => undefined);
    }
    expect(JSON.parse(data.get("holdsend:outbox")!)).toEqual([]);
  });
});
