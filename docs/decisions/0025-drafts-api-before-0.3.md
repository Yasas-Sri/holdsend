# 0025: The drafts API is settled before 0.3.0

Date: 2026-11-30. Status: accepted.

## Context

[Decision 0015](0015-drafts-and-the-1.0-promise.md) lets drafts join the 1.0 promise only if their API does not change after 0.3.0 and the final audit finds nothing that needs an API change. So the cheapest moment to find such a change is before the 0.3.0 tag. A separate agent that did not write the drafts code reviewed it on 2026-11-30 with that one question. It found three things that would each have needed a breaking change later, and two bugs that drop an edit out of the current version (never out of the history) or report a false conflict. A second agent reviewed the fix and found the same flaw in `editLinks`, plus three smaller ones in the example, and a third found two races in the example; all are fixed here too.

## Choice

Breaking, in 0.3.0, while drafts are still marked early (edits listed in [upgrading.md](../upgrading.md)):

1. **`resolveLinks(state, { chosenId?, seenIds })`.** The ids a person saw are now required, in an options object that can grow. Before, they were an optional third argument, and leaving them out closed every open head, including ones nobody saw. Without `chosenId`, the update now sits on the newest open head the person saw. Before, it sat on `state.latest` even when that head arrived after the screen was drawn, so the new version silently replaced it as current (it stayed in the history). It throws when nothing the person saw is still open, or when `chosenId` was not among what they saw.
2. **`editLinks(state, { writtenOn })`.** An edit sits on the update the person's text came from: the head the edit box was filled from, or this device's own update the log does not show yet. Before, without `mine` it sat on `state.latest`, so an edit typed while another device wrote claimed to contain that device's version, which dropped out of the current version with no conflict shown. Now that case is a conflict a person settles. `writtenOn` is required (`null` for a new draft). For this device's own unsent update, `writtenOn.baseRev` (was `mine.rev`, which read like the update's own revision, though it has none yet) is the revision it was written on: if that update never reaches the server (discarded, or refused), the next edit falls back to it instead of becoming a second root, which showed as a false conflict. Without `baseRev` it still becomes a second root: a conflict a person sees, never a hidden one.
3. **`DraftState.ids` is a `string[]`, not a `ReadonlySet`.** A server can send the state as JSON (the guide's `readDraftState` example invites it); a `Set` became `{}` and `editLinks` then threw on the device.
4. **`readDraft(log, draftId)` and `ancestorsOf(log, head, draftId)` require the draft id** and throw without it. Without it, updates of several drafts were mixed and a `baseRev` could match another draft's revision (left as documented in [decision 0009](0009-two-device-drafts.md); now it cannot happen).

Also fixed in the notes example, which apps copy: "write a version using both" passed every head drawn on screen as seen, though the combined text was made from the heads at the moment the box was filled, so a head that arrived while the person typed was closed; the page now keeps the ids the box was filled from. The draft box keeps what it was filled from (`textFrom`) for `editLinks`. "Keep version n" passes the heads drawn with its button, not ones drawn while it waited. A combined form whose heads were all closed elsewhere adds the versions open now below the person's text instead of refusing forever. Each save reads its text and what it was made from before any wait, so a refresh cannot swap one without the other. The newest own unsent edit is chosen by written time across the outbox and the page (a clock set back can pick an older one: a false conflict, never a hidden one), and a discarded edit stops counting at once. Two browser tests fail on the old page.

Documented, no code change: a `null` payload is stored as no payload; `writtenAt: null` counts as absent; an update id reused for different content after its idempotency record was purged gets the stored update back (the idempotency store refuses it while the record lives); a method added to `DraftLog` after 1.0 will be optional, since apps implement it.

## Consequences

- Nothing else in the drafts API changes before 0.3.0. The two conditions of decision 0015 now start from this API.
- Every change is in the `@holdsend/core/drafts` entry point and the notes example. `@holdsend/server` changes only in the type it returns from `readDraftState` (`ids`).
- Tests that fail on the old code: an edit typed while another device wrote, the unseen head in `resolveLinks`, the lost unsent edit, the JSON round trip, the required draft id, and the example's two browser tests.
