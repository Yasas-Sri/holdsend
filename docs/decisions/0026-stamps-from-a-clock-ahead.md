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
- `EmergencyOutbox.write` treats a queued message of the same words whose written time is later than `now + staleClaimMs` as the same tap. Its real age is unknown, and it is already waiting for a person, so the new tap joins it and the result says `duplicate` and `held`.
- Both server stores treat a claim as stale when `|now - claimedAt| > staleClaimMs`, in `claim` and in `purgeExpired`. Taking over a claim early is safe because completion checks the claim token in the same transaction as the app's write (decision 0004): the first request, if it is still alive, gets `ClaimLostError` and its write rolls back.
- `SenderLock` ignores a lease that ends more than `leaseMs` from now.

Core grew by about 30 bytes gzipped and stays inside its budget (decision 0014).

## Consequence for servers with different clocks

The server stores use the app's clock, not the database's `now()`. If two app servers' clocks differ by more than `staleClaimMs` (5 minutes by default), the server behind may now take over a live claim made by the server ahead. It could already happen the other way round. Either way the token check means only one request commits, and the client's retry gets that answer. Work a handler does outside the transaction (an email, a call to another service) may run twice, which docs/protocol.md already says to avoid. Keep server clocks in sync (NTP); this is in packages/server/README.md.

## Documented, not changed

- A post approved more than 30 days after it was written, or written just under 30 days ago by a device clock that runs behind, reaches the server with a written time older than `maxAgeMs`, which the server ignores. It is shown with no "written offline" line. docs/protocol.md says so.
- `acceptWrittenAt` uses `Date.parse` after its own format check, and V8 accepts some dates other parsers refuse (`2026-02-30` is read as 2 March, `24:00` as midnight next day). The result stays within the bounds and is for display only. docs/protocol.md says so.
- A clock jump of more than `staleClaimMs` during an attempt can let a sender without a shared lock (a service worker, a React Native headless task) take the item over before the next renewal. The server's key answers both senders with one result (decision 0004).
