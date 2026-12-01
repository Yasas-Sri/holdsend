/**
 * Emergency messages: short texts that must get out of a phone with no
 * signal, once, without misleading anyone. A delivery aid, not an emergency
 * service: apps must keep telling people to call their local emergency
 * number first. See docs/decisions/0007-emergency-messages.md.
 *
 *   import { EmergencyOutbox, smsLink } from "@holdsend/core/emergency";
 */
import { Outbox, type OutboxOptions } from "./outbox.js";
import { statusOf, type RetryResult } from "./transitions.js";
import { resolvePolicy, type OutboxItem, type Policy, type PolicyOptions } from "./types.js";

/** The payload of every emergency message. Text only. */
export interface EmergencyMessage {
  text: string;
}

export const EMERGENCY_KIND = "emergency.message";

const DAY = 24 * 60 * 60 * 1000;

export interface EmergencyOutboxOptions extends OutboxOptions<EmergencyMessage> {
  /**
   * Which messages go automatically when the connection returns:
   * - "first" (default): a message written while no other message from the
   *   same person is waiting; later ones are held until the person sends them.
   * - "all": every message.
   * - "none": none; every message waits for the person.
   */
  autoSend?: "first" | "all" | "none";
  /** The same words, written this close to a waiting message, are that message. Default ten minutes. 0 turns it off. */
  dedupeWithinMs?: number;
  /** Longest text accepted, in characters. Default 1,000. */
  maxLength?: number;
  /** Defaults to the core policy, except confirmAfterMs: one day. */
  policy?: PolicyOptions;
}

export interface WriteOptions {
  /** Who wrote it. Matching and "first" are per person. */
  owner?: string;
  /**
   * When the person wrote it. Defaults to now. Pass only the real time, for
   * example when putting back a message handed off to SMS: it decides the
   * order of tries, the one-day rule and matching. A time later than now
   * (beyond two minutes of clock difference) is refused.
   */
  writtenAt?: number;
}

export interface WriteResult {
  item: OutboxItem<EmergencyMessage>;
  /** The same words were already waiting: nothing new was queued, and `item` is that message. */
  duplicate: boolean;
  /** Queued, but held: it goes only when the person sends it (`send(key)` or `sendAll()`). */
  held: boolean;
}

/**
 * What "the same words" means: Unicode compatibility form (so an accented
 * letter typed two ways, or full-width letters, match), trimmed, runs of
 * spaces as one, lower case.
 */
export function sameWords(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export class EmergencyOutbox {
  /** The underlying outbox: flush, list, subscribe, cancel and discard live here. */
  readonly outbox: Outbox<EmergencyMessage>;
  private readonly autoSend: "first" | "all" | "none";
  private readonly dedupeWithinMs: number;
  private readonly maxLength: number;
  private readonly now: () => number;
  private readonly policy: Readonly<Policy>;

  constructor(options: EmergencyOutboxOptions) {
    const { autoSend = "first", dedupeWithinMs = 10 * 60 * 1000, maxLength = 1000, policy, ...rest } = options;
    if (autoSend !== "first" && autoSend !== "all" && autoSend !== "none") throw new RangeError('autoSend must be "first", "all" or "none"');
    if (!Number.isFinite(dedupeWithinMs) || dedupeWithinMs < 0) throw new RangeError("dedupeWithinMs must be a finite number, 0 or more");
    if (!Number.isInteger(maxLength) || maxLength < 1) throw new RangeError("maxLength must be a whole number, 1 or more");
    this.autoSend = autoSend;
    this.dedupeWithinMs = dedupeWithinMs;
    this.maxLength = maxLength;
    this.now = rest.now ?? Date.now;
    this.policy = resolvePolicy({ ...policy, confirmAfterMs: policy?.confirmAfterMs ?? DAY });
    this.outbox = new Outbox<EmergencyMessage>({ ...rest, policy: this.policy });
  }

  /**
   * Queues a message, or returns the waiting one with the same words. Call
   * `outbox.flush()` (or let auto-flush do it) to send.
   */
  async write(text: string, options: WriteOptions = {}): Promise<WriteResult> {
    if (typeof text !== "string") throw new TypeError("text must be a string");
    const trimmed = text.trim();
    if (trimmed === "") throw new TypeError("text must not be empty");
    if (trimmed.length > this.maxLength) throw new RangeError(`text must be at most ${this.maxLength} characters`);
    const at = this.now();
    const writtenAt = Math.min(options.writtenAt ?? at, at);
    if ((options.writtenAt ?? at) - at > this.policy.staleClaimMs) throw new RangeError("writtenAt must not be in the future");
    const words = sameWords(trimmed);
    let duplicate = false;
    let held = false;
    const item = await this.outbox.add(EMERGENCY_KIND, { text: trimmed }, {
      ...(options.owner !== undefined && { owner: options.owner }),
      writtenAt,
      // Stored on the message, so a service worker's plain Outbox asks too.
      askAfterMs: this.policy.confirmAfterMs,
      decide: (queued) => {
        // A store may run this more than once; only the last run counts.
        duplicate = false;
        held = false;
        const now = this.now();
        // A stuck message waits for the person to retry or discard it; it is
        // neither "the same message" nor a reason to hold a new one.
        const mine = queued.filter(
          (i) => i.kind === EMERGENCY_KIND && i.owner === options.owner && statusOf(i, now, this.policy) !== "stuck",
        );
        const same =
          this.dedupeWithinMs > 0
            ? mine.find(
                (i) =>
                  sameWords(i.payload.text) === words &&
                  // A written time later than now (beyond a claim's length)
                  // means the clock was set back since: its real age is
                  // unknown, so the same words still count as the same tap.
                  (Math.abs(i.writtenAt - writtenAt) <= this.dedupeWithinMs || i.writtenAt - now > this.policy.staleClaimMs),
              )
            : undefined;
        if (same) {
          duplicate = true;
          held = statusOf(same, now, this.policy) === "needs_confirmation";
          return same;
        }
        if (this.autoSend === "none" || (this.autoSend === "first" && mine.some((i) => i.held || statusOf(i, now, this.policy) !== "needs_confirmation"))) {
          held = true;
          return "hold";
        }
        return undefined;
      },
    });
    return { item, duplicate, held };
  }

  /** The person pressed Send on one waiting message. Flush (or kick auto-flush) afterwards. */
  send(key: string): Promise<RetryResult> {
    return this.outbox.approve(key);
  }

  /**
   * The person pressed Send all: approves every message waiting for them,
   * oldest first, including any waiting because of their age, so show when
   * each was written next to the button. Returns the keys approved, in order.
   * Flush (or kick auto-flush) afterwards.
   */
  async sendAll(owner?: string): Promise<string[]> {
    const waiting = (await this.outbox.list()).filter(
      (e) => e.status === "needs_confirmation" && e.item.kind === EMERGENCY_KIND && e.item.owner === owner,
    );
    const approved: string[] = [];
    for (const { item } of waiting) {
      const result = await this.outbox.approve(item.key);
      if (result.ok) approved.push(result.key);
    }
    return approved;
  }
}

export interface SmsLinkOptions {
  /**
   * iOS does not follow the sms: standard for several recipients, so they
   * need a different link there. Default "other". How phones read these
   * links has changed between versions: test on the phones your people use.
   */
  platform?: "ios" | "other";
}

/**
 * A link that opens the phone's messaging app with the text filled in. The
 * person still presses send there: no web page or app can send an SMS by
 * itself. Before handing off, cancel the queued message (`outbox.cancel`);
 * if that says "in_flight", tell the person it may arrive twice.
 */
export function smsLink(to: string | readonly string[], body: string, options: SmsLinkOptions = {}): string {
  const numbers = (typeof to === "string" ? [to] : [...to]).map((n) => n.replace(/[\s().-]/g, ""));
  if (numbers.length === 0 || numbers.some((n) => !/^\+?\d{2,15}$/.test(n))) {
    throw new TypeError("each number must be digits, optionally starting with +");
  }
  let text: string;
  try {
    text = encodeURIComponent(body);
  } catch {
    throw new TypeError("body must be valid text");
  }
  // In a query string a bare "+" can be read as a space, so it is encoded there.
  if (numbers.length > 1 && options.platform === "ios") return `sms://open?addresses=${numbers.map(encodeURIComponent).join(",")}&body=${text}`;
  return `sms:${numbers.join(",")}?body=${text}`;
}
