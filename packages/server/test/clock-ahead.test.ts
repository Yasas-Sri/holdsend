/**
 * A claim stamped while the server clock was ahead, read after the clock was
 * corrected (review of 2026-12-01, decision 0026). Failed before the fix.
 */
import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";
import {
  MemoryIdempotencyStore,
  PostgresIdempotencyStore,
  postgresSchema,
  type IdempotencyStore,
  type Queryable,
} from "../src/index.js";

const T0 = Date.parse("2026-10-29T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const rec = { owner: "person-a", operation: "post.create", key: "key-clock-0001", requestHash: "hs1:x" };

const db = new PGlite();
afterAll(async () => {
  await db.close();
});

async function postgres(): Promise<IdempotencyStore<unknown>> {
  await db.exec(postgresSchema("holdsend_clock"));
  await db.exec("TRUNCATE holdsend_clock");
  return new PostgresIdempotencyStore({
    db,
    table: "holdsend_clock",
    transaction: (fn) => db.transaction((tx) => fn(tx as unknown as Queryable)),
  }) as IdempotencyStore<unknown>;
}

const stores: [string, () => Promise<IdempotencyStore<unknown>>][] = [
  ["memory", async () => new MemoryIdempotencyStore() as IdempotencyStore<unknown>],
  ["postgres (PGlite)", postgres],
];

describe.each(stores)("%s: claim stamped while the clock was a day ahead", (_name, make) => {
  it("is cleared by the next purge once the clock is corrected, not a day later", async () => {
    const store = await make();
    expect((await store.claim({ ...rec, now: T0 + DAY })).type).toBe("claimed");
    // claim() itself does not take over a claim from the future (see below).
    expect((await store.claim({ ...rec, now: T0 + 10 * MIN })).type).toBe("in_progress");
    expect(await store.purgeExpired(T0 + 10 * MIN)).toBe(1);
    expect((await store.claim({ ...rec, now: T0 + 11 * MIN })).type).toBe("claimed");
  });

  it("two servers with clocks 10 minutes apart do not take a live claim from each other", async () => {
    const store = await make();
    const ahead = T0 + 10 * MIN;
    expect((await store.claim({ ...rec, now: ahead })).type).toBe("claimed");
    expect((await store.claim({ ...rec, now: T0 + 1000 })).type).toBe("in_progress");
  });

  it("a claim a little ahead (inside staleClaimMs) is still live", async () => {
    const store = await make();
    expect((await store.claim({ ...rec, now: T0 + MIN })).type).toBe("claimed");
    expect((await store.claim({ ...rec, now: T0 })).type).toBe("in_progress");
    expect(await store.purgeExpired(T0)).toBe(0);
  });
});
