# 0030: A reconnect makes items with no answer due again

Date: 2026-12-04. Status: proposed. Issue #110.

## Context

An attempt with no answer sets the item's backoff, which grows to 300 s while the device says it is online but nothing gets through. When the connection really came back, the auto-flush kick skipped items still inside that backoff, so a message waited up to five minutes on a working connection. docs/emergency.md promises the first emergency message goes when the connection returns.

## Choice

`outbox.reconnected(owner?)` clears the backoff of waiting items that have `noAnswerSince`: that backoff was set while the network was down and says nothing about the server. Any answer clears `noAnswerSince`, so items the server answered (busy, 429, 5xx) keep their backoff. It reads `noAnswerSince`, not the display-only `lastAttempt`. It sends nothing itself; `startAutoFlush` and `startNativeAutoFlush` call it on reconnect and then kick, so sending still goes through the lock and the scheduler. Same key, so nothing can be sent twice.

Rejected: calling `sendNow()` on reconnect, which also clears the backoff a busy server asked for.

## With decision 0031

Making items due at once on reconnect makes decision 0029's open point more likely: after a day offline, the first try comes in the first seconds of a connection, when no answer is most likely, and the item went stuck `"unreachable"` at once. The same pull request implements [decision 0031](0031-a-pause-is-not-silence.md) (a pause is not silence) for it.

## Size

`reconnected()` adds 36 bytes gzipped and decision 0031 adds 50: the core is 5,389 bytes, 13 over the 5,376 of decision 0014. Decision 0031 says the fix must not be dropped to fit. Finding 13 bytes would mean rewriting unrelated core code in this pull request, so the budget moves to 5,400 bytes (`scripts/size-check.mjs`). The save-skip idea of decision 0029 (about 32 bytes) will need its own room.

## Limits

A browser that never reported being offline fires no `online` event, so an item there still waits out its backoff.
