# 0026: Stamps from a clock that was ahead

Date: 2026-12-01. Status: accepted.

## Context

The final audit brief names clocks as a place to look hardest: a device clock ahead of or behind the server, set back after writing, and the 30-day rule across that. Before the audit, a separate agent reviewed every place a time is stored and later compared with `now`. Decision 0002 had already fixed one case: a claim or backoff stamped while the device clock was ahead froze an item until real time caught up. The review found the same mistake in four more places. Each one had a failing test before its fix.

1. **`giveUpAfterMs` (core).** `noAnswerSince` was set once and never checked. If it was stamped while the clock was 20 days ahead, an item with no answer kept trying, shown as sending, for about 21 days instead of becoming stuck as `unreachable` after 24 hours.
2. **Emergency dedupe (core).** Two taps of the same words count as one message when their written times are within `dedupeWithinMs`. If the clock was an hour ahead at the first tap and corrected before the second, the times were an hour apart, so the second tap became a second message. The first one waited for confirmation (its written time was now in the future) and the second went out by itself. After "Send all" the server got the same SOS twice.
3. **Server claims (`MemoryIdempotencyStore`, `PostgresIdempotencyStore`).** A claim stamped while the server clock was a day ahead was not stale to a corrected clock, and `purgeExpired` kept it. If its request died, every retry got 409 `in_progress` for about a day. The client does not count `in_progress` against `maxAttempts`, so the item showed as sending and was never shown to a person.
4. **Web lease (`SenderLock` without Web Locks).** A lease stamped while the clock was a day ahead by a tab that was then closed blocked every tab on that origin for about a day.

## Choice

The same rule in all four: a stamp later than `now` by more than the time it may legitimately run ahead was made by a clock that was ahead, so it is not trusted.

- `settle` restarts `noAnswerSince` at `now` when it is later than `now`.
- `EmergencyOutbox.write` treats a queued message of the same words whose written time is later than `now + staleClaimMs` as the same tap. Its real age is unknown, and it is already waiting for a person, so the new tap joins it and the result says `duplicate`, and `held` unless that message was already approved or is being sent.
- Both server stores' `purgeExpired` removes a claim more than `staleClaimMs` away from now in either direction, so the hourly purge production.md asks for clears a claim stamped ahead. `claim` still takes over only a claim older than `staleClaimMs`. The first version of this fix made `claim` look both ways too; a second review showed that two app servers whose clocks differ by more than `staleClaimMs` then take one claim from each other in a loop (28 rolled-back `create` runs in its test, one commit). So a dead claim stamped ahead blocks its key until the next purge, not until real time catches up.
- `SenderLock` writes its `leaseMs` into the lease record and ignores a lease that ends further from now than its own length. The first version compared with the reader's `leaseMs`, which the second review showed ignores a live lease from a tab with a longer `leaseMs` (two app versions open after a deploy). A record written before this change has no length and is respected as before.

Core grew by under 10 bytes gzipped and stays inside its budget (decision 0014).

## Consequence for servers with different clocks

The server stores use the app's clock, not the database's `now()`. If two app servers' clocks differ by more than `staleClaimMs` (5 minutes by default), the server ahead could already take over a live claim from the server behind. Now a purge run on the server behind also removes live claims made by the server ahead; each such request gets `ClaimLostError`, its write rolls back, and the handler claims again, so its work runs once more per purge. The token check still means only one request commits for a key. Work a handler does outside the transaction (an email, a call to another service) can run again, which docs/protocol.md already says to avoid. Keep server clocks in sync (NTP); this is in packages/server/README.md.

## Documented, not changed

- A post approved more than 30 days after it was written, or written just under 30 days ago by a device clock that runs behind, reaches the server with a written time older than `maxAgeMs`, which the server ignores. It is shown with no "written offline" line. docs/protocol.md says so.
- `acceptWrittenAt` uses `Date.parse` after its own format check, and V8 accepts some dates other parsers refuse (`2026-02-30` is read as 2 March, `24:00` as midnight next day). The result stays within the bounds and is for display only. docs/protocol.md says so.
- A clock jump of more than `staleClaimMs` during an attempt can let a sender without a shared lock (a service worker, a React Native headless task) take the item over before the next renewal. The server's key answers both senders with one result (decision 0004).
