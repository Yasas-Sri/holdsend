// Review of storage that fails or lies, 2026-12-02 (decision 0027).
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore, Outbox, type OutboxItem } from "@holdsend/core";
import { IndexedDbStore, createWebStore } from "../src/index.js";

const item = (key: string): OutboxItem<{ text: string }> => ({ key, kind: "note", payload: { text: key }, writtenAt: Date.now(), state: "waiting", attempts: 0, touched: false });

const realPut = IDBObjectStore.prototype.put;
/** From now on, writes to the `meta` store fail as on a full disk (the durability probe writes there). */
function fillDisk(): void {
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
    if (this.name === "meta") throw new DOMException("synthetic full disk", "QuotaExceededError");
    return realPut.apply(this, args);
  };
}
afterEach(() => {
  IDBObjectStore.prototype.put = realPut;
});

describe("createWebStore on a full disk", () => {
  it("keeps the IndexedDB store, and shows the items waiting in it, when only new writes fail", async () => {
    const factory = new IDBFactory();
    await new IndexedDbStore({ name: "synthetic-full", indexedDB: factory }).update((items) => void items.push(item("synthetic-waiting-1")));
    fillDisk();
    const reasons: unknown[] = [];
    const store = await createWebStore<{ text: string }>({ name: "synthetic-full", indexedDB: factory, onFallback: (r) => reasons.push(r) });
    expect(store).toBeInstanceOf(IndexedDbStore);
    expect(await store.isDurable()).toBe(false);
    expect(reasons).toEqual([]);
    const outbox = new Outbox({ store, send: async () => ({ type: "sent" as const }) });
    expect((await outbox.list()).map((e) => e.item.key)).toEqual(["synthetic-waiting-1"]);
    await outbox.flush();
    expect(await outbox.list()).toEqual([]);
  });

  it("falls back to memory, and says so, when nothing is waiting", async () => {
    const factory = new IDBFactory();
    fillDisk();
    const reasons: unknown[] = [];
    const store = await createWebStore({ name: "synthetic-empty", indexedDB: factory, onFallback: (r) => reasons.push(r) });
    expect(store).toBeInstanceOf(MemoryStore);
    expect(reasons).toHaveLength(1);
  });
});

describe("the IndexedDB schema version", () => {
  it("stays at 1: an older tab cannot open a database at a higher version", async () => {
    const factory = new IDBFactory();
    await new IndexedDbStore({ name: "synthetic-version", indexedDB: factory }).update((items) => void items.push(item("synthetic-v")));
    const version = await new Promise<number>((resolve, reject) => {
      const request = factory.open("synthetic-version");
      request.onsuccess = () => {
        resolve(request.result.version);
        request.result.close();
      };
      request.onerror = () => reject(request.error);
    });
    expect(version).toBe(1);
  });
});
