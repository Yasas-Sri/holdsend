# @holdsend/server

The server half of [HoldSend](https://github.com/zyakuhq/holdsend). It turns a client's retries into one write.

> Early: 0.2 is the current release line. The API may change before 1.0, and it is not ready for production yet.

ESM only. Load it with `import` on Node 20 or later, in browsers and in React Native. `require()` also works on Node 20.19 or later and 22.12 or later; on older Node, use `import()`.

## What it does

For every request that carries an `Idempotency-Key`:

1. **Claim** the key with a short statement. One concurrent request wins.
2. **Create** your resource inside a transaction.
3. **Complete** the key's record **in that same transaction**, guarded by the claim. The write and its record commit together or not at all.
4. A **retry** with the same key and the same content gets the original answer back (`Idempotent-Replayed: true`).
5. The same key with **different** content is refused (`409 key_conflict`).
6. A retry that arrives while the first attempt is **still running** waits briefly, then gets the original or `409 in_progress`.
7. A key whose resource was **deleted** answers `410 gone`, so a late retry never brings it back.

Records for completed writes are kept forever by default: something written offline can wait weeks before its last retry.

## Use it

```ts
import pg from "pg";
import { PostgresIdempotencyStore, pgPoolTransaction, postgresSchema, handleIdempotent } from "@holdsend/server";

const pool = new pg.Pool();
await pool.query(postgresSchema()); // or copy the SQL into your migrations; send it whole, it holds a DO block

const store = new PostgresIdempotencyStore({ db: pool, transaction: pgPoolTransaction(pool) });

app.post("/api/posts", async (req, res) => {
  const answer = await handleIdempotent({
    store,
    owner: req.user.id,          // from the session, never from the body
    operation: "post.create",
    headers: req.headers,
    content: req.body,           // what makes two requests "the same"
    requireKey: true,            // a request without a key could not be told apart from its retry
    create: async (tx, { writtenAt }) => {
      const { rows } = await tx.query(
        "INSERT INTO posts (body, written_at) VALUES ($1, $2) RETURNING id",
        [req.body.text, writtenAt === null ? null : new Date(writtenAt)],
      );
      // Only a 2xx answer is stored and replayed. Anything else rolls back
      // and frees the key, so a retry runs create again.
      return { status: 201, body: { id: rows[0].id }, headers: { Location: `/api/posts/${rows[0].id}` }, resourceRef: String(rows[0].id) };
    },
  });
  res.status(answer.status).set(answer.headers).json(answer.body);
});
```

When a post is deleted, call `store.tombstoneResource(tx, { owner, operation: "post.create", resourceRef: postId })` inside the delete's transaction.

## What exactly once depends on

- **A key on every create.** Pass `requireKey: true` on every endpoint that creates something. Without it, a request that arrives with no `Idempotency-Key` runs `create` with no protection at all (outcome `"unkeyed"`). The default is `false` in 0.1 so existing clients keep working; a later version may make it `true`.
- **Records kept as long as a client may retry.** `completedTtlMs` is unset by default, so completed records are kept until you erase them. If you set it, a record that expires before the client's last retry lets that retry create a second copy. Outbox items can wait a long time: a device can stay offline for weeks, and items older than `confirmAfterMs` (30 days by default) are still sent, with the same key, once the person approves them. Set `completedTtlMs` only if your clients are certain to give up sooner.
- **The owner from the session.** Records are kept per owner and operation. Take the owner from the authenticated session, never from the request.
- **Server clocks.** The stores use the app's clock (`Date.now` unless you pass `now`). `purgeExpired()` removes claims more than `staleClaimMs` away from now in either direction, so a claim stamped while a clock was ahead blocks its key only until the next purge, not until real time catches up. Keep your app servers' clocks within `staleClaimMs` of each other (NTP). Otherwise a purge on a server that is behind removes live claims of a server that is ahead, and each of those requests runs again. Only one still commits, because completion checks the claim token, but anything a handler does outside the transaction runs again too.
- **The transaction.** Pass a `pg.Pool` as `db` and `pgPoolTransaction(pool)` as `transaction`, never one shared `Client`: claims must run outside any open transaction. `pgPoolTransaction` starts each transaction at READ COMMITTED whatever the database's default, rejects when Postgres rolled back instead of committing (a statement in `create` failed and your code caught the error), and turns a connection lost during `create` into a failed request rather than a crashed process. If you write your own `transaction` function, it must do all three. PGlite's `pglite.transaction(fn)` does not notice a `COMMIT` that rolled back; with `requireKey: true` that is safe, because completion fails in such a transaction. A `create` that sends `ROLLBACK` itself is not noticed either: throw instead. Do not start a second transaction from inside `create`: it takes another connection from the pool and can wait for ever on the first one's locks. Anything `create` does outside the database (an upload, an email) runs again if the transaction fails, so make it safe to repeat.
- **Purging while a request runs.** `purgeExpired()` also removes claims older than `staleClaimMs`. A request whose claim was removed cannot commit: its write rolls back with `ClaimLostError`, and the client's retry gets the answer of the request that did commit. This is tested against a real Postgres server.

## Keeping it tidy and private

- **Store a small result.** What `create` returns is kept and replayed for as long as the record lives (forever by default). Usually `{ id }` is enough. Do not put the person's content or other personal data in it unless the client needs it back.
- **Purge on a schedule.** Run `store.purgeExpired()` every hour or so. It removes expired records and claims nobody finished.
- **Erase an owner.** When an account is deleted or a person asks for erasure, call `store.forgetOwner(userId)` after the account itself is gone.

## Browsers: CORS

If the client runs on another origin, the server must allow and expose the headers:

```
Access-Control-Allow-Headers: Content-Type, Idempotency-Key, Written-At
Access-Control-Expose-Headers: Idempotent-Replayed
```

## The written time

`writtenAt` is the time the author says they wrote the post. It is accepted only on keyed requests and only within bounds (at most two minutes ahead, at most 30 days back), but any client can send it, so treat it as the author's claim. Store it in its own column and show it as such. **Order feeds by arrival time, never by written time.**

## Stores

- `PostgresIdempotencyStore`: any client with `query(text, params)` (node-postgres, PGlite). Tested against a real Postgres engine.
- `MemoryIdempotencyStore`: the same contract in memory, for tests.

Both pass the same contract checks. To write a store for another database, copy [test/idempotency-store-contract.ts](https://github.com/zyakuhq/holdsend/blob/main/test/idempotency-store-contract.ts) from the repository and run your store through it; it needs a way to make an empty store and to write one row of your data inside the store's transaction.

`postgresSchema()` is safe to run at every start: once the table, its column and its indexes exist, it takes no lock on the table, so a backup or a long transaction does not hold up claims while an instance starts. When something is missing (the first deploy, or an upgrade that adds a column or an index) it does lock the table and waits for such a transaction. For those deploys, run it with a short lock timeout and retry when it times out, for example `await pool.query("SET LOCAL lock_timeout = '2s';\n" + postgresSchema())` (`SET LOCAL` lasts only for this text, so pooled connections are not left with the timeout), or run it in your migrations instead of at start. Two instances that start at once wait for each other on an advisory lock instead of failing.

## One draft on two devices (early)

Early in 0.2, settled for 0.3 (decision 0025). `acceptDraftUpdate` stores every update of a draft with a revision number from the server, never refuses one for being stale, and commits it together with its idempotency record. `readDraftState` lists the open heads. `MemoryDraftLog` and `PostgresDraftLog` (with `postgresDraftSchema()`) keep the log; both pass the same contract checks, and a log for another database can be run through them by copying [test/draft-log-contract.ts](https://github.com/zyakuhq/holdsend/blob/main/test/draft-log-contract.ts). See [one draft on two devices](https://github.com/zyakuhq/holdsend/blob/main/docs/drafts.md).

## Licence

Apache-2.0
