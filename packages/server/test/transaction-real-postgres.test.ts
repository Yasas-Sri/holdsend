/**
 * The transaction around claim, app work and completion, on a real Postgres
 * server (decision 0028). Runs when HOLDSEND_PG_URL is set.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresDraftLog,
  PostgresIdempotencyStore,
  acceptDraftUpdate,
  handleIdempotent,
  pgPoolTransaction,
  postgresDraftSchema,
  postgresSchema,
  type Queryable,
} from "../src/index.js";

const url = process.env.HOLDSEND_PG_URL;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe.skipIf(!url)("the Postgres transaction, real server", () => {
  let pool: pg.Pool;
  let store: PostgresIdempotencyStore;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 10 });
    await pool.query("DROP TABLE IF EXISTS holdsend_idempotency; DROP TABLE IF EXISTS holdsend_draft_updates; DROP TABLE IF EXISTS tx_posts;");
    await pool.query(postgresSchema());
    await pool.query(postgresDraftSchema());
    await pool.query("CREATE TABLE tx_posts (id SERIAL PRIMARY KEY, body TEXT NOT NULL UNIQUE)");
    store = new PostgresIdempotencyStore({ db: pool, transaction: pgPoolTransaction(pool) });
  });
  afterAll(async () => {
    await pool?.end();
  });

  it("does not answer 201 for a write that rolled back because the app caught a failed statement", async () => {
    await pool.query("INSERT INTO tx_posts (body) VALUES ('taken')");
    const run = handleIdempotent<Queryable>({
      store,
      owner: "o",
      operation: "post.create",
      headers: {},
      content: {},
      create: async (tx) => {
        await tx.query("INSERT INTO tx_posts (body) VALUES ('swallowed')");
        try {
          await tx.query("INSERT INTO tx_posts (body) VALUES ('taken')");
        } catch {
          // An optional write the app ignores. Postgres has aborted the transaction.
        }
        return { status: 201, body: {} };
      },
    });
    await expect(run).rejects.toThrow(/rolled back/);
    const n = await pool.query("SELECT count(*)::int AS n FROM tx_posts WHERE body = 'swallowed'");
    expect(n.rows[0].n).toBe(0);
  });

  it("survives a connection killed while the app does other work: the claim is freed and the retry creates once", async () => {
    let first = true;
    const request = () =>
      handleIdempotent<Queryable>({
        store,
        owner: "o",
        operation: "post.create",
        headers: { "Idempotency-Key": "killed-key-0001" },
        content: { x: 1 },
        create: async (tx) => {
          await tx.query("INSERT INTO tx_posts (body) VALUES ('killed')");
          if (first) {
            first = false;
            const pid = (await tx.query("SELECT pg_backend_pid() AS pid")).rows[0] as { pid: number };
            await pool.query("SELECT pg_terminate_backend($1)", [pid.pid]);
            // Work outside the database (an upload, say) while the connection dies.
            await sleep(300);
          }
          return { status: 201, body: {} };
        },
      });
    await expect(request()).rejects.toThrow();
    const left = await pool.query("SELECT count(*)::int AS n FROM holdsend_idempotency WHERE key = 'killed-key-0001'");
    expect(left.rows[0].n).toBe(0);
    expect((await request()).outcome).toBe("created");
    const n = await pool.query("SELECT count(*)::int AS n FROM tx_posts WHERE body = 'killed'");
    expect(n.rows[0].n).toBe(1);
  });

  for (const level of ["repeatable read", "serializable"]) {
    it(`gives 20 edits of one draft 20 revisions when the database default is ${level}`, async () => {
      const strict = new pg.Pool({ connectionString: url, max: 10, options: `-c default_transaction_isolation=${level.replace(" ", "\\ ")}` });
      try {
        expect((await strict.query("SHOW transaction_isolation")).rows[0].transaction_isolation).toBe(level);
        const strictStore = new PostgresIdempotencyStore({ db: strict, transaction: pgPoolTransaction(strict) });
        const log = new PostgresDraftLog({ db: strict });
        const draftId = `iso-${level.replace(" ", "-")}`;
        const keys = Array.from({ length: 20 }, (_, i) => `${draftId}-${String(i).padStart(4, "0")}`);
        const answers = await Promise.all(
          keys.map((k) => acceptDraftUpdate({ store: strictStore, log, owner: "p", headers: { "Idempotency-Key": k }, update: { draftId, reason: "edit" }, waitMs: 10_000 })),
        );
        expect(answers.map((a) => a.status)).toEqual(keys.map(() => 201));
        const revs = (await log.list("p", draftId)).map((u) => u.rev).sort((a, b) => a - b);
        expect(revs).toEqual(keys.map((_, i) => i + 1));
        const stuck = await strict.query("SELECT count(*)::int AS n FROM holdsend_idempotency WHERE state = 'in_progress'");
        expect(stuck.rows[0].n).toBe(0);
      } finally {
        await strict.end();
      }
    });
  }
});
