# 0028: The Postgres transaction

Date: 2026-12-03. Status: accepted.

## Context

The final audit brief names the Postgres transaction as a place to look hardest: claim, app work and completion in one transaction, a connection that drops between them, the advisory lock in `PostgresDraftLog`, and `postgresSchema()` with long transactions open. Before the audit, a separate agent read `handleIdempotent`, `PostgresIdempotencyStore`, `pgPoolTransaction` and `PostgresDraftLog`, and tried each case on a real Postgres 16 server. It found no path that doubles or loses an item sent with a key. It found three problems, all in `pgPoolTransaction` and the docs around it, each reproduced.

1. **A lost connection crashed the process.** pg-pool stops listening for a client's `error` events while the client is checked out, and `pgPoolTransaction` added no listener. When the server ended the connection while `create` did work outside the database (a failover, a killed backend, `idle_in_transaction_session_timeout`), the client emitted `error` with nobody listening, and Node ended the process. Every request in flight on that server died, and their claims blocked their keys with `409 in_progress` until `staleClaimMs` (five minutes).
2. **A rollback counted as a commit.** When a statement inside the transaction fails and the app catches the error, Postgres aborts the transaction; the later `COMMIT` succeeds but rolls back, with the command tag `ROLLBACK`. `pgPoolTransaction` returned as if it had committed. With a key, the completion statement fails in the aborted transaction, so nothing was wrong. Without a key (`requireKey` off), `handleIdempotent` answered `201` for a write that was never saved.
3. **The isolation level was the database's default.** `docs/drafts.md` said `pgPoolTransaction` uses READ COMMITTED, but it sent a plain `BEGIN`. Where the database or role default is REPEATABLE READ, 18 of 20 concurrent edits of one draft failed with a duplicate revision (the snapshot is taken before the advisory lock is granted); at SERIALIZABLE they failed to serialize. Each became a `500` the client retries. At SERIALIZABLE, `release()` (one `DELETE` outside the transaction) also failed to serialize, and the handler ignores a failed release, so four claims blocked their keys for five minutes.

## Choice

1. `pgPoolTransaction` listens for `error` on the client while it holds it. An error marks the client broken: the next query fails, the transaction rolls back, the handler frees the claim, and the client is destroyed instead of going back to the pool. The listener is removed before release. `PoolLike` says the client may have `on` and `removeListener` (both optional, so other pools still fit).
2. `pgPoolTransaction` rejects when `COMMIT` answers with the `ROLLBACK` tag. `QueryResultLike` has an optional `command`. The `IdempotencyStore.transaction` doc comment says a transaction function rejects when the database rolled back.
3. `pgPoolTransaction` starts every transaction with `BEGIN ISOLATION LEVEL READ COMMITTED`. The claim guard and the draft log's lock are reasoned at that level, so it is not an option. `release()` tries again, up to three times in all, when the `DELETE` fails to serialize or deadlocks (`40001`, `40P01`).

The server README says what an app's own `transaction` function must do, that `db` must be a pool and never one shared client, and that `create` must not start a second transaction (it takes another connection and can wait for ever on the first one's locks). Postgres cannot see that wait as a deadlock, so a library check is not possible; it is documented only.

Tests: `packages/server/test/pg-pool-transaction.test.ts` (fake pool, every run) and `packages/server/test/transaction-real-postgres.test.ts` (CI's `postgres` job). Eight fail on the code before this change, and the old code also crashes the test run with an unhandled `error` event.

A second agent reviewed the fix against pg-pool's source (it removes its own listener when a client is checked out and adds it back on release, so there is no window without one) and on the real server. It found no code bug; its two doc corrections are in (PGlite and a `ROLLBACK` sent by `create`, below, and savepoints in upgrading.md).

## Not changed

`pglite.transaction(fn)`, the advice for PGlite, does not notice a `COMMIT` that rolled back either, and neither does `pgPoolTransaction` when `create` itself sends `ROLLBACK` (Postgres then answers `COMMIT` with only a notice). With a key both are safe, because completion fails in an aborted or ended transaction; the README says so and tells apps to throw instead.


An app's own `transaction` function at REPEATABLE READ can still turn a lost claim into a serialization error (`40001`) instead of `ClaimLostError`: the request answers `500` and the client's retry gets the stored answer. Mapping that error would hide real serialization failures, and READ COMMITTED is now required.

## Checked and found correct

A `COMMIT` that commits but whose answer is lost: the handler throws, `release()` finds the record completed and removes nothing, and the client's retry replays without running `create` again. A connection killed during `create`: the transaction rolls back, the claim is freed, and the retry creates one row. A `COMMIT` that fails (a deferred constraint): rolled back, released, retried. A `ROLLBACK` that fails: the client is destroyed and the first error is thrown. At READ COMMITTED, a takeover or purge that waits on the completion's row lock sees the committed row and changes nothing; a takeover that commits first makes the old holder's completion throw `ClaimLostError`. The draft log's advisory lock is per transaction, so it is safe with pooled connections and PgBouncer in transaction mode; it is always taken before the idempotency row, and claims and releases run outside the transaction, so there is no lock cycle. `postgresSchema()` behaves as decision 0019 says.
