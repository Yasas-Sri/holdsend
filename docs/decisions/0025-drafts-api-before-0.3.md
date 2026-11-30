# 0025: The drafts API is settled before 0.3.0

Date: 2026-11-30. Status: accepted.

## Context

[Decision 0015](0015-drafts-and-the-1.0-promise.md) lets drafts join the 1.0 promise only if their API does not change after 0.3.0 and the final audit finds nothing that needs an API change. So the cheapest moment to find such a change is before the 0.3.0 tag. A separate agent that did not write the drafts code reviewed it on 2026-11-30 with that one question. It found three things that would each have needed a breaking change later, and two bugs that drop an edit out of the current version (never out of the history) or report a false conflict.

## Choice

Breaking, in 0.3.0, while drafts are still marked early (edits listed in [upgrading.md](../upgrading.md)):

1. **`resolveLinks(state, { chosenId?, seenIds })`.** The ids a person saw are now required, in an options object that can grow. Before, they were an optional third argument, and leaving them out closed every open head, including ones nobody saw. Without `chosenId`, the update now sits on the newest open head the person saw. Before, it sat on `state.latest` even when that head arrived after the screen was drawn, so the new version silently replaced it as current (it stayed in the history). It throws when nothing the person saw is still open, or when `chosenId` was not among what they saw.
2. **`editLinks(state, { id, baseRev })`.** The field of `mine` was called `rev`, which read like the unsent update's own revision (it has none yet) but was used as the revision it was written on. It is now `baseRev`, so an app can pass its unsent update as it is. When that update never reaches the server (discarded, or stuck), the next edit falls back to that revision instead of becoming a second root, which showed as a false conflict. If `baseRev` is left out the edit still becomes a second root: a conflict a person sees, never a hidden one. We did not default it to `state.latest`, because that would claim the edit was written on a version it may never have contained.
3. **`DraftState.ids` is a `string[]`, not a `ReadonlySet`.** A server can send the state as JSON (the guide's `readDraftState` example invites it); a `Set` became `{}` and `editLinks` then threw on the device.
4. **`readDraft(log, draftId)` and `ancestorsOf(log, head, draftId)` require the draft id** and throw without it. Without it, updates of several drafts were mixed and a `baseRev` could match another draft's revision (left as documented in [decision 0009](0009-two-device-drafts.md); now it cannot happen).

Also fixed: the notes example's "write a version using both" passed every head drawn on screen as seen, though the combined text was made from the heads at the moment the box was filled. A head that arrived while the person typed was closed. The page now keeps the ids the box was filled from. A browser test fails on the old page.

Documented, no code change: a `null` payload is stored as no payload; `writtenAt: null` counts as absent; an update id reused for different content after its idempotency record was purged gets the stored update back (the idempotency store refuses it while the record lives); a method added to `DraftLog` after 1.0 will be optional, since apps implement it.

## Consequences

- Nothing else in the drafts API changes before 0.3.0. The two conditions of decision 0015 now start from this API.
- Every change is in the `@holdsend/core/drafts` entry point and the notes example. `@holdsend/server` changes only in the type it returns from `readDraftState` (`ids`).
- Tests that fail on the old code: the unseen-head case, the lost unsent edit, the JSON round trip, the required draft id, and the example's browser test.
