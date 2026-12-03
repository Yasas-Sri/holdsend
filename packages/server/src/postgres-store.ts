/**
 * A Postgres idempotency store.
 *
 * Works with any client that has `query(text, params)` returning `{ rows }`:
 * node-postgres (`pg`) Pool or Client, PGlite, and other drivers with a thin
 * wrapper. Every changing statement uses RETURNING, so drivers that report no
 * row count work too. No runtime dependency on any of them.
 *
 * Create the table once with `postgresSchema()` (or copy the SQL into your
 * migrations).
 */
import { newKey } from "@holdsend/core";
import {
  ClaimLostError,
  type ClaimInput,
  type ClaimOutcome,
  type CompleteInput,
  type IdempotencyStore,
  type RecordId,
  type ResourceId,
  type StoredResult,
  type StoreOptions,
} from "./types.js";

export interface QueryResultLike {
  rows: unknown[];
  rowCount?: number | null;
  /** PGlite reports affected rows under this name. */
  affectedRows?: number;
  /** The command tag (node-postgres): "ROLLBACK" for a COMMIT that rolled back. */
  command?: string;
}

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<QueryResultLike>;
}

export interface PostgresStoreOptions extends StoreOptions {
  /** Used for claims and releases, outside any transaction. */
  db: Queryable;
  /**
   * Runs `fn` inside one transaction and passes the transaction's client.
   * For node-postgres use `pgPoolTransaction(pool)`; for PGlite pass
   * `(fn) => pglite.transaction(fn)`, which does not notice a COMMIT that
   * rolled back (use `requireKey`, so completion fails in that case).
   */
  transaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>;
  /** Table name. Letters, digits and underscores, optionally schema-qualified. Default "holdsend_idempotency". */
  table?: string;
  /** Clock for claims (epoch ms). Default Date.now. */
  now?: () => number;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}(\.[A-Za-z_][A-Za-z0-9_]{0,62})?$/;
const DEFAULT_STALE_CLAIM_MS = 5 * 60 * 1000;

function quoteTable(name: string): string {
  if (!IDENTIFIER.test(name)) throw new TypeError(`invalid table name: ${name}`);
  return name
    .split(".")
    .map((part) => `"${part}"`)
    .join(".");
}

/**
 * Rows a statement touched. Every changing statement here ends in
 * RETURNING, so the returned rows are the count, whatever the driver reports
 * as rowCount (some report nothing at all).
 */
function touched(result: QueryResultLike): number {
  return result.rows.length;
}

/** A short, stable fingerprint of the table name, so index names stay under Postgres's 63-byte limit and never collide. */
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** A catalog lookup for one index on the table. Reading the catalog takes no lock on the table. */
function hasIndex(quotedTable: string, index: string): string {
  return `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = to_regclass('${quotedTable}') AND c.relname = '${index}'`;
}

/**
 * The DDL for the store's table. Idempotent: safe to run on every deploy.
 *
 * Once the table and its indexes exist, running it again takes no lock on the
 * table, so an instance that runs it at startup does not hold up claims while
 * a backup or a long transaction has the table open (issue #54). The column
 * and indexes are looked up in the catalog first, and the `ALTER TABLE` and
 * `CREATE INDEX` statements, which lock the table even when they have nothing
 * to do, run only when something is missing. When they do run (the first
 * deploy, or an upgrade that adds something), they wait for such a
 * transaction; run that deploy with a short `lock_timeout`, see the README.
 *
 * The text holds a `DO` block, so send it whole: do not split it on `;`.
 * Sent whole, it is one transaction, and an advisory lock (not a table lock)
 * keeps two instances that start at once from creating the same thing.
 */
export function postgresSchema(table = "holdsend_idempotency"): string {
  const t = quoteTable(table);
  const base = `holdsend_${shortHash(table)}`;
  // Two instances starting at once would both create what is missing and one
  // would fail on a catalog unique index; this lock (not a table lock, held
  // until the end of the text's implicit transaction) makes the second wait.
  const lockKey = Number.parseInt(shortHash(`holdsend_schema:${table}`), 36) | 0;
  return `
SELECT pg_advisory_xact_lock(${lockKey});
CREATE TABLE IF NOT EXISTS ${t} (
  owner         TEXT NOT NULL,
  operation     TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('in_progress', 'completed', 'gone')),
  claim_token   TEXT,
  claimed_at    TIMESTAMPTZ,
  result_status INTEGER,
  result_body   JSONB,
  result_headers JSONB,
  resource_ref  TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ,
  PRIMARY KEY (owner, operation, key),
  CHECK (state <> 'in_progress' OR (claim_token IS NOT NULL AND claimed_at IS NOT NULL)),
  CHECK (state <> 'completed' OR result_status IS NOT NULL)
);
DO $holdsend$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${t}') AND attname = 'result_headers' AND NOT attisdropped) THEN
    ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS result_headers JSONB;
  END IF;
  IF NOT EXISTS (${hasIndex(t, `${base}_resource_idx`)}) THEN
    CREATE INDEX IF NOT EXISTS "${base}_resource_idx" ON ${t} (owner, operation, resource_ref) WHERE resource_ref IS NOT NULL;
  END IF;
  IF NOT EXISTS (${hasIndex(t, `${base}_expires_idx`)}) THEN
    CREATE INDEX IF NOT EXISTS "${base}_expires_idx" ON ${t} (expires_at) WHERE expires_at IS NOT NULL;
  END IF;
  IF NOT EXISTS (${hasIndex(t, `${base}_claims_idx`)}) THEN
    CREATE INDEX IF NOT EXISTS "${base}_claims_idx" ON ${t} (claimed_at) WHERE state = 'in_progress';
  END IF;
END
$holdsend$;
`.trim();
}

interface Row {
  request_hash: string;
  state: "in_progress" | "completed" | "gone";
  claim_token: string | null;
  claimed_at: Date | string | null;
  result_status: number | null;
  result_body: unknown;
  result_headers: unknown;
}

function toMs(value: Date | string | null): number {
  if (value === null) return 0;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function parseBody(value: unknown): unknown {
  // Read as text (`::text` in the query), so every driver returns the JSON
  // itself. Guessing from a parsed value would turn a body that is the string
  // "42" into the number 42.
  return typeof value === "string" ? JSON.parse(value) : value;
}

export class PostgresIdempotencyStore implements IdempotencyStore<Queryable> {
  private readonly db: Queryable;
  private readonly runTransaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>;
  private readonly t: string;
  private readonly staleClaimMs: number;
  private readonly completedTtlMs: number | undefined;
  private readonly clock: () => number;

  constructor(options: PostgresStoreOptions) {
    this.db = options.db;
    this.runTransaction = options.transaction;
    this.t = quoteTable(options.table ?? "holdsend_idempotency");
    this.staleClaimMs = options.staleClaimMs ?? DEFAULT_STALE_CLAIM_MS;
    this.completedTtlMs = options.completedTtlMs;
    this.clock = options.now ?? Date.now;
  }

  async claim(input: ClaimInput): Promise<ClaimOutcome> {
    const now = new Date(input.now ?? this.clock());
    // Two rounds at most: the second only after removing an expired record.
    for (let round = 0; round < 2; round += 1) {
      const token = newKey();
      const inserted = await this.db.query(
        `INSERT INTO ${this.t} (owner, operation, key, request_hash, state, claim_token, claimed_at)
         VALUES ($1, $2, $3, $4, 'in_progress', $5, $6)
         ON CONFLICT (owner, operation, key) DO NOTHING
         RETURNING 1`,
        [input.owner, input.operation, input.key, input.requestHash, token, now],
      );
      if (touched(inserted) === 1) return { type: "claimed", token };

      const found = await this.db.query(
        `SELECT request_hash, state, claim_token, claimed_at, result_status, result_body::text AS result_body, result_headers::text AS result_headers, expires_at
           FROM ${this.t} WHERE owner = $1 AND operation = $2 AND key = $3`,
        [input.owner, input.operation, input.key],
      );
      const row = found.rows[0] as (Row & { expires_at: Date | string | null }) | undefined;
      // Released or purged between the insert and the select: try again.
      if (!row) continue;

      if (row.expires_at !== null && toMs(row.expires_at) <= now.getTime()) {
        await this.db.query(
          `DELETE FROM ${this.t} WHERE owner = $1 AND operation = $2 AND key = $3 AND expires_at IS NOT NULL AND expires_at <= $4 RETURNING 1`,
          [input.owner, input.operation, input.key, now],
        );
        continue;
      }
      return this.decide(input, row, now);
    }
    return { type: "in_progress" };
  }

  private async decide(input: ClaimInput, row: Row, now: Date): Promise<ClaimOutcome> {
    if (row.state === "gone") return { type: "gone" };
    if (row.request_hash !== input.requestHash) return { type: "conflict" };
    if (row.state === "completed") {
      if (row.result_status === null) return { type: "conflict" };
      const headers = parseBody(row.result_headers);
      const result: StoredResult = { status: row.result_status, body: parseBody(row.result_body) };
      if (headers && typeof headers === "object") result.headers = headers as Record<string, string>;
      return { type: "replay", result };
    }
    // In progress with the same request. Take over a claim nobody finished,
    // with the same guard completion uses: the old token must still be current.
    // Only a past claim is taken over here. A claim stamped while a clock was
    // ahead is cleared by purgeExpired; taking it over here would let two
    // servers with clocks apart take it from each other in a loop.
    if (now.getTime() - toMs(row.claimed_at) > this.staleClaimMs) {
      const token = newKey();
      const taken = await this.db.query(
        `UPDATE ${this.t}
            SET claim_token = $5, claimed_at = $6, updated_at = now()
          WHERE owner = $1 AND operation = $2 AND key = $3 AND state = 'in_progress' AND claim_token = $4
          RETURNING 1`,
        [input.owner, input.operation, input.key, row.claim_token, token, now],
      );
      if (touched(taken) === 1) return { type: "claimed", token };
    }
    return { type: "in_progress" };
  }

  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.runTransaction(fn);
  }

  async completeInTransaction(tx: Queryable, input: CompleteInput): Promise<void> {
    const expiresAt = this.completedTtlMs === undefined ? null : new Date(this.clock() + this.completedTtlMs);
    const updated = await tx.query(
      `UPDATE ${this.t}
          SET state = 'completed', claim_token = NULL, result_status = $5, result_body = $6::jsonb,
              result_headers = $9::jsonb, resource_ref = $7, expires_at = $8, updated_at = now()
        WHERE owner = $1 AND operation = $2 AND key = $3 AND state = 'in_progress' AND claim_token = $4
        RETURNING 1`,
      [
        input.owner,
        input.operation,
        input.key,
        input.token,
        input.result.status,
        JSON.stringify(input.result.body ?? null),
        input.resourceRef ?? null,
        expiresAt,
        input.result.headers === undefined ? null : JSON.stringify(input.result.headers),
      ],
    );
    if (touched(updated) !== 1) throw new ClaimLostError();
  }

  async release(id: RecordId, token: string): Promise<void> {
    // At a SERIALIZABLE default, even this one statement can fail to
    // serialize. The handler cannot retry a failed release, and the claim
    // would block its key until it is stale, so try a few times here.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.db.query(
          `DELETE FROM ${this.t} WHERE owner = $1 AND operation = $2 AND key = $3 AND state = 'in_progress' AND claim_token = $4`,
          [id.owner, id.operation, id.key, token],
        );
        return;
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (attempt >= 3 || (code !== "40001" && code !== "40P01")) throw err;
      }
    }
  }

  async tombstoneResource(tx: Queryable, { owner, operation, resourceRef }: ResourceId): Promise<number> {
    const updated = await tx.query(
      `UPDATE ${this.t}
          SET state = 'gone', request_hash = '', result_status = NULL, result_body = NULL, result_headers = NULL,
              expires_at = NULL, updated_at = now()
        WHERE owner = $1 AND operation = $2 AND resource_ref = $3 AND state = 'completed'
        RETURNING 1`,
      [owner, operation, resourceRef],
    );
    return touched(updated);
  }

  async purgeExpired(now: number = this.clock()): Promise<number> {
    const at = new Date(now);
    const staleBefore = new Date(now - this.staleClaimMs);
    // Either way: a claim stamped while a clock was ahead is cleared too.
    const staleAfter = new Date(now + this.staleClaimMs);
    const deleted = await this.db.query(
      `DELETE FROM ${this.t}
        WHERE (expires_at IS NOT NULL AND expires_at <= $1)
           OR (state = 'in_progress' AND (claimed_at < $2 OR claimed_at > $3))
        RETURNING 1`,
      [at, staleBefore, staleAfter],
    );
    return touched(deleted);
  }

  async forgetOwner(owner: string): Promise<number> {
    const deleted = await this.db.query(`DELETE FROM ${this.t} WHERE owner = $1 RETURNING 1`, [owner]);
    return touched(deleted);
  }
}

/** The part of a node-postgres `Pool` that `pgPoolTransaction` uses. */
export interface PoolLike {
  connect(): Promise<
    Queryable & {
      release(err?: unknown): void;
      /** node-postgres clients are event emitters; see `pgPoolTransaction`. */
      on?(event: "error", listener: (err: unknown) => void): unknown;
      removeListener?(event: "error", listener: (err: unknown) => void): unknown;
    }
  >;
}

/**
 * A `transaction` function for a node-postgres Pool: BEGIN, COMMIT, or ROLLBACK on error.
 *
 * Always READ COMMITTED, whatever the database's default: the claim guard and
 * `PostgresDraftLog`'s lock rely on it. Rejects when Postgres rolled back
 * instead of committing (a statement inside `fn` failed and `fn` caught the
 * error). A connection that drops while `fn` runs fails the transaction
 * instead of crashing the process.
 */
export function pgPoolTransaction(pool: PoolLike): <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T> {
  return async <T>(fn: (tx: Queryable) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    let broken: unknown;
    // pg-pool listens for a checked-out client's errors only while it is idle.
    // A connection lost now (a failover, a killed backend) would emit 'error'
    // with no listener, which ends the Node process. Keep it and destroy the
    // client instead; the next query fails and the transaction rolls back.
    const onError = (err: unknown): void => {
      broken ??= err;
    };
    client.on?.("error", onError);
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const value = await fn(client);
      const done = await client.query("COMMIT");
      // COMMIT of a transaction in which a statement failed succeeds, but
      // rolls back: Postgres answers with the ROLLBACK command tag.
      if (done.command === "ROLLBACK") throw new Error("transaction rolled back: a statement inside it failed");
      return value;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        broken ??= rollbackErr;
      }
      throw err;
    } finally {
      client.removeListener?.("error", onError);
      // A client whose connection failed is in an unknown state: destroy it.
      client.release(broken);
    }
  };
}
