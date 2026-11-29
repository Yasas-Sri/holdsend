# 0024: A redirect is not the server's answer

Date: 2026-11-29. Status: accepted.

## Context

Before the final audit, a separate agent reviewed `classifyResponse` and the `hs1:` request fingerprint, two areas the audit brief names. It found no mapping that retries what must not be retried, and no fingerprint collision for real content. It did find a way to lose an item outside the library's own code: `classifyResponse` sees only the status, and every `send()` pattern in the docs and examples used `fetch` with its default `redirect: "follow"`. A request redirected to a sign-in page (an expired session) or a Wi-Fi login page ends in a `200` from that page, so the item is marked sent and removed though the server never saw it.

## Choice

- Every documented and example `send()` passes `redirect: "error"`. A redirect then makes `fetch` throw, which the outbox already treats as no answer: the item waits and goes again with the same key. One setup that worked before stops working: an endpoint URL that is itself redirected (http to https, another host, a trailing slash). Its items now wait until `giveUpAfterMs` and are then stuck as `"unreachable"`, so protocol.md tells apps to point `send()` at the final URL.
- docs/protocol.md gets a "Redirects" section: send without following redirects, answer an expired login with `401` (retried) and not a redirect, use HTTPS.
- React Native's `fetch` may follow redirects whatever `redirect` says, so its README says the server-side points are what protect the item there. We do not claim the option works on every platform.
- `classifyResponse` does not change. It cannot see where an answer came from, and checking bodies or content types would put rules about the app's own API into the core, which is at its size budget.

## Smaller findings fixed in the docs

- The fingerprint spec now says the operation length counts UTF-16 code units and keys sort by UTF-16 code unit, and that array-index keys come first in numeric order (as `JSON.stringify` writes them), so a server in another language can compute the same `hs1:` value. Operations should be ASCII names; two operations with lone surrogates can share a fingerprint.
- The `server_busy` row in protocol.md said such items are retried with growing waits, which read as "forever". They are retried up to `maxAttempts` answers (5 by default; 409 `in_progress` does not count), then stuck with `attempts_exhausted` and the same key.
- The comment in `protocol.ts` said the code may come from `error.code`; the docs and patterns read only the top-level `code`, which is what the server sends.

## Not changed

`Retry-After` is ignored. The server sends `Retry-After: 1` with 409 `in_progress`, and the default first wait is one second, so nothing changes in practice. Honouring it is left for after 1.0 if someone needs it.
