# 0031: A pause is not silence

Date: 2026-12-08. Status: accepted (2026-12-09). Implemented together with issue #110 in pull request #116 by its outside contributor; the cap was raised to the longest retry delay when that is longer, see the note at the end.

## Context

Decision 0029, point 3, left one problem open: time offline counts toward `giveUpAfterMs`. `noAnswerSince` is set by the first attempt that gets no answer and kept until any answer comes. If the device then stays offline for more than a day with nothing trying (the outbox's `isOnline` says offline, or the app is closed), the first attempt after reconnecting that gets no answer makes the item stuck as `"unreachable"`, though it was tried for only a moment. Nothing is lost or sent twice; the person sees "Try again". But the first seconds of a new connection are when no answer is most likely, and #116 makes items due exactly then, so the problem gets more common once #110 is fixed.

Decision 0029 asked for two things at once: time when nothing tried to send must not count, and a request that keeps failing (wrong address, blocked endpoint) must still become `"unreachable"`.

## What was tried

Prototyped on 2026-12-08 on a local branch (not merged), with the existing core tests and four new scenarios. A separate agent reviewed the design and the prototype the same day; its findings are folded in below.

1. **Count a gap between two silent attempts only up to the longest retry delay (5 minutes by default).** Fixes the pause, but three existing tests fail: a sender that tries once an hour (an Android background task, a page opened now and then) would count 5 minutes per hour, so a wrong address took about twelve days to show as `"unreachable"`. Rejected: it breaks the second half of decision 0029's ask.
2. **Count a gap only up to `giveUpAfterMs / 8` (3 hours by default).** All 193 existing core tests pass. Chosen.

The two approaches decision 0029 had already rejected (moving `noAnswerSince` by how late an attempt came after `retryAt`; not giving up on the first attempt after a pause) stay rejected for its reasons.

## Choice

- A new bookkeeping field on the stored item, `noAnswerAt`: when the last attempt with no answer ended. Set by every settle with no answer (`noAnswerSince` is set only by the first), cleared wherever `noAnswerSince` is cleared (any answer, `retry()`, `approve()`).
- In `claim()`, before the attempt starts: `idle = now - noAnswerAt - giveUpAfterMs / 8`. When `idle > 0` and `noAnswerSince >= 0`, both `noAnswerSince` and `noAnswerAt` move later by `idle`. The start of the attempt is known exactly there, so claim renewals and `retryAt` being cleared (by `sendNow` or #116) do not matter.
  - Moving both keeps `noAnswerSince <= noAnswerAt <= now - giveUpAfterMs / 8`. Moving only `noAnswerSince` (the first prototype) shifted twice when a dead sender's claim was taken over: `noAnswerSince` passed now, `settle` reset it to now, and an app killed mid-attempt again and again never reached `"unreachable"`.
  - The `noAnswerSince >= 0` guard covers a `noAnswerAt` without a `noAnswerSince` (after rolling back to an older version, which clears one field and keeps the one it does not know). Without it, `undefined + idle` is NaN, a JSON store saves `null`, and the item counts as silent since 1970 and goes stuck at once.
- Items stored before the change have `noAnswerSince` and no `noAnswerAt`; they keep today's behaviour until their next answer or silent attempt.
- No new policy field. The pause limit follows `giveUpAfterMs`, so an app that sets a shorter give-up time also gets a shorter pause limit.

What it does, measured on the prototype with the default policy:

| Case | Today | With this change |
| --- | --- | --- |
| One silent attempt, two days with nothing trying, one more silent attempt | `stuck`, `"unreachable"` | waiting |
| Silent tries every hour for 20 hours, two days with nothing trying, then silent tries every hour | `stuck` at the first try after the pause | waiting after the pause, `stuck` within the next few hours |
| Silent tries every hour (wrong address) | `stuck` after about 24 hours | unchanged |
| Silent tries every 4 hours | `stuck` after about 28 hours | `stuck` after about 36 hours (each 4-hour gap counts 3) |

Limits, said plainly:

- A pause shorter than 3 hours still counts in full. An item silent for 23 hours while trying, then offline for 2 hours, still gives up on its first silent attempt after reconnecting. It had been tried for most of a day, so that is accepted.
- A sender whose tries are more than 3 hours apart reaches `"unreachable"` later than `giveUpAfterMs` says: after about `giveUpAfterMs` x (gap / 3 hours), so tries every 6 hours give up after about 48 hours. The `giveUpAfterMs` doc comment must say "counted while something tries to send".
- Never-twice and never-lost do not depend on this: it changes only when an item is shown as stuck, and a stuck item keeps its key and stays until a person acts.

## Cost

Core grows 53 bytes with both review fixes (5,303 to 5,356 of 5,376). #116 adds 36 bytes, so both together are about 16 bytes over the budget of decision 0014, and the save-skip idea of decision 0029 (32 bytes) waits behind them. The implementing pull request either finds the bytes in the core or raises the budget in its own decision record; it must not drop the fix to fit.

## What the implementing pull request adds

- `noAnswerAt` in `OutboxItem` (types.ts), in `api/core.api.txt` (`npm run api`), in protocol.md's table of library bookkeeping fields (which carries the stored-format promise for 1.x), and in `fullItem()` of `test/store-contract.ts`, so custom stores are checked to keep it.
- Tests that fail on today's code: the two-day pause; silence before and after a pause; and the existing hourly test still giving up. Plus: a dead sender's claim taken over (the count must not shift twice), a `noAnswerAt` with no `noAnswerSince` (must not go stuck), and one `EmergencyOutbox` test (a tap after a pause joins the waiting message).
- Wording "counted while something tries to send" in the `giveUpAfterMs` and `"unreachable"` doc comments (types.ts) and in protocol.md's redirect note ("waits 24 hours"); a CHANGELOG line under behaviour changes; remove "not fixed yet" from the CHANGELOG and docs/final-audit.md.
- A review by a separate agent before merge, as for every change to `settle` and `claim`.

## Note on merge (2026-12-09)

The review before merge found that with a short `giveUpAfterMs` (under 40 minutes with the default delays) the library's own backoff counted as a pause: an app with a 10 minute limit gave up after about 34 minutes instead of 14. The cap is now `max(giveUpAfterMs / 8, longest retry delay)`, which changes nothing for the default policy. A test pins it, and the orphan `noAnswerAt` test now saves the queue as JSON between claim and settle, as every store does, so it fails without the guard.
