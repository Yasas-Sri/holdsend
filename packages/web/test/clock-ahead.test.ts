/**
 * A lease stamped while the clock was ahead, read after the clock was
 * corrected (review of 2026-12-01, decision 0026). Failed before the fix.
 */
import { describe, expect, it } from "vitest";
import { SenderLock, type LeaseStorage } from "../src/index.js";

const T0 = Date.parse("2026-10-29T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function memoryStorage(): { storage: LeaseStorage; map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
    },
  };
}

describe("lease stamped while the clock was ahead", () => {
  it("does not block every tab once the clock is corrected", async () => {
    const { storage, map } = memoryStorage();
    map.set("holdsend-sender.holder", JSON.stringify({ holder: "dead-tab", until: T0 + DAY + 15_000, lease: 15_000 }));
    const lock = new SenderLock({ webLocks: null, leaseStorage: storage, now: () => T0 + MIN, wait: async () => {} });
    expect((await lock.run(async () => 1)).ran).toBe(true);
  });

  it("a live lease from a tab with a longer leaseMs still blocks", async () => {
    const { storage } = memoryStorage();
    const a = new SenderLock({ webLocks: null, leaseStorage: storage, leaseMs: 60_000, refreshMs: 20_000, now: () => T0, wait: async () => {} });
    const b = new SenderLock({ webLocks: null, leaseStorage: storage, now: () => T0 + 1000, wait: async () => {} });
    let inner: boolean | undefined;
    const outer = await a.run(async () => {
      inner = (await b.run(async () => 1)).ran;
    });
    expect(outer.ran).toBe(true);
    expect(inner).toBe(false);
  });

  it("an older record without its lease length is still respected", async () => {
    const { storage, map } = memoryStorage();
    map.set("holdsend-sender.holder", JSON.stringify({ holder: "old-tab", until: T0 + 60_000 }));
    const lock = new SenderLock({ webLocks: null, leaseStorage: storage, now: () => T0, wait: async () => {} });
    expect((await lock.run(async () => 1)).ran).toBe(false);
  });

  it("a live lease from another tab still blocks (unchanged)", async () => {
    const { storage, map } = memoryStorage();
    map.set("holdsend-sender.holder", JSON.stringify({ holder: "other-tab", until: T0 + 10_000 }));
    const lock = new SenderLock({ webLocks: null, leaseStorage: storage, now: () => T0, wait: async () => {} });
    expect((await lock.run(async () => 1)).ran).toBe(false);
  });
});
