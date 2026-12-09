/**
 * The outbox rules, as pure functions over a list of items.
 *
 * Nothing here does I/O or reads a clock: the list, the time and any new key
 * are arguments. Each function that changes the list is meant to run inside
 * ONE atomic read-modify-write of the store (see Store.update), so it decides
 * against the queue as it is at that instant, not against an old snapshot.
 *
 * The three guards against sending twice:
 *   1. one sender at a time per device (the store's lock, in platform packages)
 *   2. a per-item claim taken inside one atomic update (claim)
 *   3. the server's idempotency key, which turns any duplicate that still gets
 *      through into a replay of the original
 *
 * The guard against sending zero times: an item leaves the list only when the
 * server confirmed it, or when a person removes it.
 */
import type { AttemptOutcome, ItemStatus, OutboxItem, Policy } from "./types.js";
import { DEFAULT_POLICY } from "./types.js";

function find<P>(items: OutboxItem<P>[], key: string): OutboxItem<P> | undefined {
  return items.find((i) => i.key === key);
}

/**
 * A sender holds this item and has renewed its claim recently. A claim
 * stamped further in the future than a claim can last was made while the
 * device clock was ahead (it has since been set back); it is treated as
 * stale rather than frozen until real time catches up.
 */
export function isClaimLive(item: OutboxItem, now: number, policy: Policy = DEFAULT_POLICY): boolean {
  if (item.state !== "sending") return false;
  const age = now - (item.claimedAt ?? 0);
  return age <= policy.staleClaimMs && age >= -policy.staleClaimMs;
}

/** The latest moment an item's backoff may hold it: never longer than the longest delay, even after the clock was set back. */
function retryDue(item: OutboxItem, now: number, policy: Policy): boolean {
  if (item.retryAt === undefined) return true;
  const longest = Math.max(...policy.retryDelaysMs);
  return now >= item.retryAt || item.retryAt - now > longest;
}

/**
 * Whether an item belongs in a flush for `owner`. A flush for one owner sends
 * only that owner's items; a flush for no owner sends everything. Items added
 * without an owner are sent only by a flush for no owner, so on a shared
 * device they never go out under whoever happens to be signed in.
 */
function forOwner(item: OutboxItem, owner: string | undefined): boolean {
  return owner === undefined || item.owner === owner;
}

/**
 * Held, or written longer ago than the confirmation age; not approved, not finished.
 * Such an item is never sent automatically: the world it was written about
 * may have moved on. A person sees it and chooses Send or Discard.
 *
 * A written time later than now (by more than a claim can last) means the
 * device clock was set back after writing, so the item's real age is unknown:
 * it asks too, rather than going out stale while the clock catches up.
 */
export function needsConfirmation(item: OutboxItem, now: number, policy: Policy = DEFAULT_POLICY): boolean {
  if (item.state === "sent" || item.approvedAt !== undefined) return false;
  const age = now - item.writtenAt;
  if (!item.held && age <= policy.confirmAfterMs && age >= -policy.staleClaimMs && now <= (item.askBy ?? now)) return false;
  // Being sent right now is not "waiting for a person": it is being sent.
  return !isClaimLive(item, now, policy);
}

/** May an automatic sender take this item now (for this owner)? */
export function isSendable(item: OutboxItem, now: number, policy: Policy = DEFAULT_POLICY, owner?: string): boolean {
  if (!forOwner(item, owner)) return false;
  if (needsConfirmation(item, now, policy)) return false;
  if (item.attempts >= policy.maxAttempts) return false;
  // Backing off after a failed attempt, however often flush() is called.
  if (!retryDue(item, now, policy)) return false;
  if (item.state === "waiting") return true;
  // A claim nobody renewed: its sender is gone. Take it over, same key.
  if (item.state === "sending") return !isClaimLive(item, now, policy);
  return false;
}

/** What a person sees for this item. */
export function statusOf(item: OutboxItem, now: number, policy: Policy = DEFAULT_POLICY): ItemStatus {
  if (item.state === "sent") return "sent";
  if (needsConfirmation(item, now, policy)) return "needs_confirmation";
  if (item.state === "stuck") return "stuck";
  if (isClaimLive(item, now, policy)) return "sending";
  // A dead claim with no automatic attempts left will never be picked up again.
  if (item.state === "sending" && item.attempts >= policy.maxAttempts) return "stuck";
  // Tried before without an answer: it may be on the server, so it is
  // finished with its same key, never silently dropped.
  if (item.touched) return "sending";
  return "waiting";
}

/**
 * Takes one item for sending. Returns a copy of the claimed item, or null if
 * it is no longer sendable (another sender took it or finished it since the
 * caller's snapshot).
 */
export function claim<P>(
  items: OutboxItem<P>[],
  key: string,
  token: string,
  now: number,
  policy: Policy = DEFAULT_POLICY,
  owner?: string,
): OutboxItem<P> | null {
  const item = find(items, key);
  if (!item || !isSendable(item, now, policy, owner)) return null;
  // Taking over a claim nobody renewed: its sender died mid-send, with no answer.
  if (item.state === "sending") item.lastAttempt = "no_answer";
  // A pause is not silence (decision 0031): of a gap since the last attempt
  // with no answer (offline, app closed), at most giveUpAfterMs / 8 counts,
  // or the longest retry delay if that is longer (a short giveUpAfterMs).
  // Both stamps move, so a takeover of a dead sender's claim cannot shift twice.
  const idle = now - item.noAnswerAt! - Math.max(policy.giveUpAfterMs / 8, ...policy.retryDelaysMs);
  if (idle > 0 && item.noAnswerSince! >= 0) {
    item.noAnswerSince! += idle;
    item.noAnswerAt! += idle;
  }
  item.state = "sending";
  item.claimedAt = now;
  item.claimToken = token;
  item.attempts += 1;
  item.touched = true;
  return { ...item };
}

/** A live sender says it is still working on this item. */
export function renewClaim(items: OutboxItem[], key: string, token: string, now: number): boolean {
  const item = find(items, key);
  if (!item || item.state !== "sending" || item.claimToken !== token) return false;
  item.claimedAt = now;
  return true;
}

/**
 * Records what one attempt ended as.
 *
 * "sent" is always recorded, whoever reports it: it is a fact about the
 * server. Any other outcome is recorded only by the sender that still holds
 * the claim, so a slow sender whose claim was taken over cannot undo the work
 * of the sender that took it.
 */
export function settle(items: OutboxItem[], key: string, token: string, outcome: AttemptOutcome, now: number, policy: Policy = DEFAULT_POLICY): void {
  const item = find(items, key);
  if (!item || item.state === "sent") return;

  if (outcome.type === "sent") {
    item.state = "sent";
    item.sentAt = now;
    delete item.claimedAt;
    delete item.claimToken;
    delete item.lastError;
    delete item.stuckReason;
    delete item.lastAttempt;
    return;
  }

  if (item.state !== "sending" || item.claimToken !== token) return;
  delete item.claimedAt;
  delete item.claimToken;
  item.lastAttempt = outcome.type === "retry" ? (outcome.noAnswer ? "no_answer" : "server_busy") : outcome.type === "busy" ? "server_busy" : "refused";
  // Cut long messages (a proxy's whole error page): every stored byte is rewritten on each save.
  if (outcome.error) item.lastError = { ...outcome.error, message: String(outcome.error.message ?? "").slice(0, 500).replace(/[\ud800-\udbff]$/, "") };
  const answered = !(outcome.type === "retry" && outcome.noAnswer);
  if (answered) {
    delete item.noAnswerSince;
    delete item.noAnswerAt;
  }
  if (!(outcome.type === "retry" && outcome.timedOut)) delete item.timeouts;

  switch (outcome.type) {
    case "busy":
      // The server is still finishing an earlier attempt. Not this attempt's
      // fault, so it does not count; look again shortly.
      item.state = "waiting";
      item.attempts = Math.max(0, item.attempts - 1);
      item.retryAt = now + (policy.retryDelaysMs[0] ?? 1000);
      return;
    case "retry": {
      const failures = (item.failures ?? 0) + 1;
      item.failures = failures;
      const delays = policy.retryDelaysMs;
      item.retryAt = now + (delays[Math.min(failures - 1, delays.length - 1)] ?? 60_000);
      if (outcome.timedOut) item.timeouts = (item.timeouts ?? 0) + 1;
      if (outcome.noAnswer) {
        // Nothing came back: this says nothing about the request, only about
        // the network, so it does not use up the attempt budget. But silence
        // that lasts longer than giveUpAfterMs is shown to the person.
        item.attempts = Math.max(0, item.attempts - 1);
        // A start stamped while the clock was ahead would put off giving up
        // by as long as the clock was wrong; restart the count from now.
        const since = item.noAnswerSince! <= now ? item.noAnswerSince! : (item.noAnswerSince = now);
        item.noAnswerAt = now;
        if (now - since > policy.giveUpAfterMs) {
          item.state = "stuck";
          item.stuckReason = "unreachable";
          return;
        }
      }
      if (item.attempts >= policy.maxAttempts) {
        item.state = "stuck";
        item.stuckReason = "attempts_exhausted";
      } else {
        item.state = "waiting";
      }
      return;
    }
    case "conflict":
      item.state = "stuck";
      item.stuckReason = "key_conflict";
      return;
    case "refused":
      item.state = "stuck";
      item.stuckReason = "refused";
      return;
  }
}

export type CancelResult =
  /** Removed. It never left the device and never will. */
  | "cancelled"
  /** Refused: it is being sent, or was tried before and may be on the server. */
  | "in_flight"
  /** No such item, or it was already delivered. */
  | "not_found";

/**
 * A person cancels one waiting item. Only an item that no sender has ever
 * touched can truthfully be cancelled: once an attempt started, the request
 * may have reached the server, and removing the local copy would throw away
 * the same-key retry that settles it.
 */
export function cancel(items: OutboxItem[], key: string): CancelResult {
  const index = items.findIndex((i) => i.key === key);
  const item = items[index];
  if (!item || item.state === "sent") return "not_found";
  if (item.touched || item.state === "sending") return "in_flight";
  items.splice(index, 1);
  return "cancelled";
}

/**
 * A person approves sending one item that needs confirmation. The key stays
 * the same: an earlier attempt may already be on the server, and the same key
 * is what makes the server answer with that original. The one exception is
 * an item whose key the server already refused as a conflict: resending it
 * with that key could only be refused again, so it gets a new one, and the
 * result says so (`newKey: true`, see RetryResult for what that means).
 */
export function approve(items: OutboxItem[], key: string, now: number, newKey: () => string, policy: Policy = DEFAULT_POLICY): RetryResult {
  const item = find(items, key);
  if (!item || item.state === "sent") return { ok: false, reason: "not_found" };
  if (!needsConfirmation(item, now, policy)) return { ok: false, reason: "not_waiting_for_approval" };
  item.approvedAt = now;
  const replaced = item.state === "stuck" && item.stuckReason === "key_conflict";
  if (replaced) item.key = newKey();
  freshStart(item);
  return { ok: true, key: item.key, newKey: replaced };
}

/** Clears everything an earlier run of attempts left behind, after a person decided to send again. */
function freshStart(item: OutboxItem): void {
  item.state = "waiting";
  item.attempts = 0;
  delete item.claimedAt;
  delete item.claimToken;
  delete item.stuckReason;
  delete item.retryAt;
  delete item.failures;
  delete item.noAnswerSince;
  delete item.noAnswerAt;
  delete item.timeouts;
  delete item.lastError;
  delete item.lastAttempt;
}

/**
 * What a person's Send (approve) or Try again (retry) did. `ok: false` says
 * why nothing changed: the item is gone (`not_found`), or it is not in the
 * state that button is for.
 */
export type RetryResult =
  | RetryStarted
  | { ok: false; reason: "not_found" | "not_stuck" | "not_waiting_for_approval" };

export interface RetryStarted {
  ok: true;
  /** The key the item will be sent with. */
  key: string;
  /**
   * True when the item got a new key. That happens only after a key
   * conflict: the server holds a DIFFERENT request under the old key, so the
   * old key can never succeed. Be honest with the person here: if the
   * request under the old key was an earlier version of this same content
   * (for example the app changed what it sends between attempts), sending
   * with a new key can publish a second copy. Ask before sending when that
   * is possible.
   */
  newKey: boolean;
}

/**
 * A person retries one stuck item. Its attempts are reset. It keeps its key,
 * so a copy that did reach the server is answered with, not duplicated,
 * unless the server refused the key itself as a conflict (see RetryResult).
 */
export function retry(items: OutboxItem[], key: string, now: number, newKey: () => string, policy: Policy = DEFAULT_POLICY): RetryResult {
  const item = find(items, key);
  if (!item || item.state === "sent") return { ok: false, reason: "not_found" };
  if (statusOf(item, now, policy) !== "stuck") return { ok: false, reason: "not_stuck" };
  const replaced = item.stuckReason === "key_conflict";
  if (replaced) item.key = newKey();
  freshStart(item);
  return { ok: true, key: item.key, newKey: replaced };
}

export type DiscardResult =
  /** Removed. It never reached the server. */
  | "discarded"
  /** Removed, but an earlier attempt may have reached the server. */
  | "discarded_may_exist"
  /** Refused: a live sender holds it right now. */
  | "in_flight"
  | "not_found";

/**
 * A person removes one item that is stuck, needs confirmation, or was never
 * sent. Refused while a live sender holds it. The result says honestly
 * whether a copy may already exist on the server.
 */
export function discard(items: OutboxItem[], key: string, now: number, policy: Policy = DEFAULT_POLICY): DiscardResult {
  const index = items.findIndex((i) => i.key === key);
  const item = items[index];
  if (!item || item.state === "sent") return "not_found";
  if (isClaimLive(item, now, policy)) return "in_flight";
  items.splice(index, 1);
  return item.touched ? "discarded_may_exist" : "discarded";
}

/**
 * How long until something waiting may be tried again, in ms from `now`, or
 * undefined if nothing is waiting on time: the end of an item's backoff, or
 * the moment another sender's claim goes stale (if that sender died, nobody
 * else will look at the item again unless a flush runs then).
 */
export function nextWakeMs(items: OutboxItem[], now: number, policy: Policy = DEFAULT_POLICY, owner?: string): number | undefined {
  let soonest: number | undefined;
  const consider = (at: number) => {
    const inMs = Math.max(0, at - now);
    if (soonest === undefined || inMs < soonest) soonest = inMs;
  };
  for (const item of items) {
    if (!forOwner(item, owner)) continue;
    if (item.attempts >= policy.maxAttempts || needsConfirmation(item, now, policy)) continue;
    if (isClaimLive(item, now, policy)) consider((item.claimedAt ?? 0) + policy.staleClaimMs + 1);
    else if ((item.state === "waiting" || item.state === "sending") && !retryDue(item, now, policy)) consider(item.retryAt ?? now);
  }
  return soonest;
}

/** Drops delivered items. Returns how many were removed. */
export function pruneSent(items: OutboxItem[]): number {
  const before = items.length;
  const keep = items.filter((i) => i.state !== "sent");
  items.splice(0, items.length, ...keep);
  return before - keep.length;
}
