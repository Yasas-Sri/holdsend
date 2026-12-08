# 0029: Offline in the middle of a flush

Date: 2026-12-04. Status: accepted.

## Context

The last area on the pre-audit list not yet reviewed on its own: the device loses its connection while `Outbox.flush` is sending. The review read `Outbox.pass` and `attempt`, `claim` and `settle` in `transitions.ts`, `createFlushScheduler`, both auto-flush helpers and `runBackgroundFlush`, and tried each case below in tests.

What holds (no change; pinned by `packages/core/test/offline-mid-flush.test.ts`):

- A request that reached the server before the connection dropped counts as "no answer". The item keeps its key and is finished with it on the next flush, so the server keeps one copy.
- An attempt abandoned at its timeout whose request reaches the server later also leaves one copy: the retry carries the same key, and the server answers with the stored result.
- When the outbox's `isOnline` says offline partway through, the pass stops. The items it did not reach are untouched (no attempt counted, no retry delay, no `noAnswerSince`), and the report says `deferredOffline`.

Found:

1. **The scheduler could stall.** `createFlushScheduler` scheduled the next pass only when a report had `retry` or `busy`. A pass where the outbox saw the device go offline before trying anything has neither, only `deferredOffline`. If the scheduler's own `isOnline` never saw the drop (an outbox with a different signal, for example NetInfo's `isInternetReachable` while the scheduler follows `isConnected`), no reconnect event came either. When no other item was waiting on a timer (a retry delay, or another sender's claim), nothing was scheduled, and the items waited until the next `kick()`: the next `add`, or the app returning to the foreground.
2. **Apps without `isOnline` try every item while offline.** The `Outbox` default is "always online", and the READMEs did not show one. A flush that loses the connection then tries every remaining item; each fails fast with no answer, gets a retry delay and a `noAnswerSince`. Nothing is lost or doubled, but those items then wait out their delay after reconnecting (issue #110) and start counting toward `giveUpAfterMs` (point 3).
3. **Time offline counts toward "unreachable".** `noAnswerSince` is set at the first attempt with no answer and kept until an answer comes. If the device then stays offline for longer than `giveUpAfterMs` (24 hours by default) without trying, the first attempt after reconnecting that gets no answer (common in the first seconds of a connection) makes the item stuck as `"unreachable"`, though it was tried for only a moment. Nothing is lost or doubled; the person sees "Try again", which sends with the same key.

## Choice

1. The scheduler treats `deferredOffline` as work remaining and schedules a pass on its backoff. While its own `isOnline` says offline, that pass does nothing and schedules nothing, so an offline device is not polled. The cost, found by the second review: when the scheduler says online and the outbox says offline for a long time, a pass runs about once a minute, and each pass saves the queue once though nothing changed. Accepted; skipping a save that changes nothing is a possible later improvement. A report with both `deferredOffline` and `nextCheckInMs` follows the backoff, as one with `retry` already did.
2. The web README's example passes `isOnline: () => navigator.onLine !== false`; the React Native README says to pass one and why. Docs only: the default stays, since the core cannot know the platform.
3. Not changed today. The fix belongs in the same place as issue #110 (what happens to items that got no answer when the connection comes back), which an outside contributor offered to fix and which waits for their pull request until 2026-12-10. Changing that path now would conflict with their work. Whoever fixes #110 (them, or the nightly run after 2026-12-10) handles this too: time when nothing tried to send must not count as silence, while a wrong address or a blocked request that keeps failing while the app is open must still become `"unreachable"`. The design is proposed in [decision 0031](0031-a-pause-is-not-silence.md). Two approaches were weighed and rejected for now: moving `noAnswerSince` forward by how late an attempt came after its `retryAt` (lost when `sendNow` or the #110 fix clears `retryAt`), and not giving up on the first attempt after a pause (needs the attempt's start time, which claim renewals overwrite).

## Review

A second agent that did not write the change reviewed it: no path that loses or doubles an item, the scheduler test fails on the old code and passes on the new. Its wording corrections (this record, the CHANGELOG, the audit brief, the React Native README) are in.

## Tests

`offline-mid-flush.test.ts`: four tests. The scheduler test fails on the code before this change; the other three pin behaviour that was already right.
