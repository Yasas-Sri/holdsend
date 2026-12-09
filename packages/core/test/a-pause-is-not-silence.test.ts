/**
 * Decision 0031: a pause is not silence. Time when nothing tried to send
 * (offline, app closed) does not count toward giveUpAfterMs; a request that
 * keeps failing while something tries still becomes "unreachable".
 */
import { describe, expect, it } from "vitest";
import { EmergencyOutbox, type EmergencyMessage } from "../src/emergency.js";
import { claim, settle } from "../src/transitions.js";
import { DEFAULT_POLICY, MemoryStore, Outbox, type AttemptOutcome, type OutboxItem } from "../src/index.js";

const T0 = Date.parse("2026-12-08T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NO_ANSWER: AttemptOutcome = { type: "retry", noAnswer: true };

/** An outbox whose every attempt gets no answer, on a clock the test moves. */
function silent() {
  const clock = { t: T0 };
  let calls = 0;
  const outbox = new Outbox<{ text: string }>({
    store: new MemoryStore(),
    now: () => clock.t,
    policy: { claimRenewMs: 0 },
    send: async () => {
      calls += 1;
      throw new TypeError("Failed to fetch");
    },
  });
  const state = async () => (await outbox.list())[0]!.item;
  return { clock, outbox, state, calls: () => calls };
}

function waitingItem(extra: Partial<OutboxItem> = {}): OutboxItem[] {
  return [{ key: "sos-key-0001", kind: "note", payload: {}, writtenAt: T0, state: "waiting", attempts: 0, touched: true, ...extra }];
}

describe("a pause is not silence (decision 0031)", () => {
  it("one silent attempt, two days with nothing trying, one more silent attempt: still waiting", async () => {
    const { clock, outbox, state, calls } = silent();
    await outbox.add("note", { text: "need help" });
    await outbox.flush();
    clock.t += 2 * DAY;
    await outbox.flush();
    expect(calls()).toBe(2);
    expect((await state()).state).toBe("waiting");
  });

  it("silence before and after a pause adds up, the pause counts only up to giveUpAfterMs / 8", async () => {
    const { clock, outbox, state } = silent();
    await outbox.add("note", { text: "need help" });
    for (let h = 0; h <= 20; h += 1) {
      await outbox.flush();
      clock.t += HOUR;
    }
    clock.t += 2 * DAY;
    await outbox.flush(); // 20 hours of tries, then 3 hours of the pause: 23 hours
    expect((await state()).state).toBe("waiting");
    for (let h = 0; h < 3 && (await state()).state !== "stuck"; h += 1) {
      clock.t += HOUR;
      await outbox.flush();
    }
    expect((await state()).stuckReason).toBe("unreachable");
  });

  it("a takeover of a dead sender's claim does not move the count twice", () => {
    const items = waitingItem();
    claim(items, "sos-key-0001", "first", T0, DEFAULT_POLICY);
    settle(items, "sos-key-0001", "first", NO_ANSWER, T0, DEFAULT_POLICY);
    const pausedUntil = T0 + 2 * DAY;
    claim(items, "sos-key-0001", "dies", pausedUntil, DEFAULT_POLICY); // the app is killed mid-send
    const later = pausedUntil + DEFAULT_POLICY.staleClaimMs + 1;
    expect(claim(items, "sos-key-0001", "takes-over", later, DEFAULT_POLICY)).not.toBeNull();
    const [item] = items;
    expect(item!.noAnswerSince!).toBeLessThanOrEqual(item!.noAnswerAt!);
    expect(item!.noAnswerAt!).toBeLessThanOrEqual(later - DEFAULT_POLICY.giveUpAfterMs / 8);
    // Silence counted so far: the pause's 3 hours. Not 0 (moved twice, then reset to now), not 2 days.
    expect(later - item!.noAnswerSince!).toBe(DEFAULT_POLICY.giveUpAfterMs / 8);
  });

  it("a noAnswerAt left without a noAnswerSince (after a rollback) does not make an item stuck", () => {
    let items = waitingItem({ noAnswerAt: T0 - 2 * DAY });
    claim(items, "sos-key-0001", "tok", T0, DEFAULT_POLICY);
    // Every store saves as JSON between claim and settle: a NaN would come back as null.
    items = JSON.parse(JSON.stringify(items)) as typeof items;
    settle(items, "sos-key-0001", "tok", NO_ANSWER, T0, DEFAULT_POLICY);
    expect(items[0]!.state).toBe("waiting");
    expect(items[0]!.noAnswerSince).toBe(T0);
    expect(JSON.parse(JSON.stringify(items[0]))).toEqual(items[0]); // no NaN to be saved as null
  });

  it("a short giveUpAfterMs: the library's own backoff is not a pause", () => {
    const policy = { ...DEFAULT_POLICY, giveUpAfterMs: 10 * MIN };
    let items = waitingItem();
    let t = T0;
    for (let i = 0; i < 4 && items[0]!.state === "waiting"; i++) {
      claim(items, "sos-key-0001", `tok${i}`, t, policy);
      settle(items, "sos-key-0001", `tok${i}`, NO_ANSWER, t, policy);
      items = JSON.parse(JSON.stringify(items)) as typeof items;
      t += 5 * MIN; // the longest default retry delay
    }
    // Silent since T0, tried every 5 minutes: gives up at the third retry (15 minutes), not later.
    expect(items[0]!.state).toBe("stuck");
    expect(items[0]!.stuckReason).toBe("unreachable");
  });

  it("emergency: a tap after a pause joins the waiting message instead of starting a second one", async () => {
    const clock = { t: T0 };
    const emergency = new EmergencyOutbox({
      store: new MemoryStore<EmergencyMessage>(),
      now: () => clock.t,
      policy: { claimRenewMs: 0, giveUpAfterMs: 2 * HOUR },
      dedupeWithinMs: 6 * HOUR,
      send: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const first = await emergency.write("Need help at the station", { owner: "p1" });
    await emergency.outbox.flush();
    clock.t += 3 * HOUR; // the phone was off
    await emergency.outbox.flush();
    const again = await emergency.write("need help at the station", { owner: "p1" });
    expect(again).toMatchObject({ duplicate: true });
    expect(again.item.key).toBe(first.item.key);
    expect(await emergency.outbox.list()).toHaveLength(1);
  });
});
