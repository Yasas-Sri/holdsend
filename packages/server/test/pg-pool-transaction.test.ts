/**
 * `pgPoolTransaction` and `release` against a fake pool, so these run
 * without a database (decision 0028). The real-Postgres versions are in
 * transaction-real-postgres.test.ts.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { PostgresIdempotencyStore, pgPoolTransaction, type QueryResultLike } from "../src/index.js";

class FakeClient extends EventEmitter {
  sent: string[] = [];
  released: unknown[] = [];
  commitTag = "COMMIT";
  failAfterError = false;
  async query(text: string): Promise<QueryResultLike> {
    if (this.failAfterError) throw new Error("Client was closed and is not queryable");
    this.sent.push(text);
    return { rows: [], command: text === "COMMIT" ? this.commitTag : (text.split(" ")[0] ?? "") };
  }
  release(err?: unknown): void {
    this.released.push(err);
  }
}

function poolOf(client: FakeClient) {
  return { connect: async () => client };
}

describe("pgPoolTransaction", () => {
  it("starts READ COMMITTED whatever the database's default is", async () => {
    const client = new FakeClient();
    await pgPoolTransaction(poolOf(client))(async () => "ok");
    expect(client.sent).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT"]);
    expect(client.released).toEqual([undefined]);
  });

  it("rejects when COMMIT rolled back because a statement inside failed", async () => {
    const client = new FakeClient();
    client.commitTag = "ROLLBACK";
    await expect(pgPoolTransaction(poolOf(client))(async () => "looks fine")).rejects.toThrow(/rolled back/);
    expect(client.sent.at(-1)).toBe("ROLLBACK");
    expect(client.released).toHaveLength(1);
  });

  it("keeps a connection error from crashing the process and destroys the client", async () => {
    const client = new FakeClient();
    const lost = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
    const run = pgPoolTransaction(poolOf(client))(async (tx) => {
      // With no listener, this emit would throw, as it ends a real process.
      client.emit("error", lost);
      client.failAfterError = true;
      await tx.query("INSERT INTO posts VALUES (1)");
    });
    await expect(run).rejects.toThrow(/not queryable/);
    expect(client.released).toEqual([lost]);
    expect(client.listenerCount("error")).toBe(0);
  });

  it("stops listening when the client goes back to the pool", async () => {
    const client = new FakeClient();
    await pgPoolTransaction(poolOf(client))(async () => undefined);
    expect(client.listenerCount("error")).toBe(0);
  });
});

describe("PostgresIdempotencyStore.release", () => {
  const id = { owner: "o", operation: "post.create", key: "release-key-01" };
  function storeFailing(codes: (string | undefined)[]) {
    let calls = 0;
    const db = {
      async query(): Promise<QueryResultLike> {
        const code = codes[calls];
        calls += 1;
        if (calls <= codes.length) throw Object.assign(new Error(`failed ${code ?? ""}`), { code });
        return { rows: [] };
      },
    };
    const store = new PostgresIdempotencyStore({ db, transaction: () => Promise.reject(new Error("unused")) });
    return { store, calls: () => calls };
  }

  it("tries again when the delete could not serialize or deadlocked", async () => {
    const { store, calls } = storeFailing(["40001", "40P01"]);
    await store.release(id, "token");
    expect(calls()).toBe(3);
  });

  it("gives up after three tries", async () => {
    const { store, calls } = storeFailing(["40001", "40001", "40001"]);
    await expect(store.release(id, "token")).rejects.toThrow(/40001/);
    expect(calls()).toBe(3);
  });

  it("does not retry other errors", async () => {
    const { store, calls } = storeFailing(["08006"]);
    await expect(store.release(id, "token")).rejects.toThrow(/08006/);
    expect(calls()).toBe(1);
  });
});
