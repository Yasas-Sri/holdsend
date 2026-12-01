/**
 * Stamps written while the device clock was ahead, then read after the clock
 * was corrected (review of 2026-12-01, decision 0026). Each test failed on the
 * code before its fix.
 */
import { describe, expect, it } from "vitest";
import { EmergencyOutbox, type EmergencyMessage } from "../src/emergency.js";
import { MemoryStore, Outbox } from "../src/index.js";

const T0 = Date.parse("2026-10-29T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("clock ahead, then corrected", () => {
  it("giveUpAfterMs counts from the corrected clock, not from a start stamped ahead", async () => {
    const clock = { t: T0 };
    const outbox = new Outbox<{ n: number }>({
      store: new MemoryStore(),
      now: () => clock.t,
      send: async () => {
        throw new TypeError("Failed to fetch");
      },
      policy: { claimRenewMs: 0 },
    });
    await outbox.add("post", { n: 1 });
    clock.t = T0 + 20 * DAY; // clock 20 days ahead: silence starts "then"
    await outbox.sendNow();
    for (let h = 1; h <= 48; h++) {
      clock.t = T0 + h * HOUR; // clock corrected
      await outbox.sendNow();
    }
    const [entry] = await outbox.list();
    expect(entry!.item.state).toBe("stuck");
    expect(entry!.item.stuckReason).toBe("unreachable");
  });

  it("a start stamped in the past still gives up on time (unchanged)", async () => {
    const clock = { t: T0 };
    const outbox = new Outbox<{ n: number }>({
      store: new MemoryStore(),
      now: () => clock.t,
      send: async () => {
        throw new TypeError("Failed to fetch");
      },
      policy: { claimRenewMs: 0 },
    });
    await outbox.add("post", { n: 1 });
    for (let h = 0; h <= 25; h++) {
      clock.t = T0 + h * HOUR;
      await outbox.sendNow();
    }
    const [entry] = await outbox.list();
    expect(entry!.item.stuckReason).toBe("unreachable");
  });

  it("the same emergency words tapped again after the clock was set back are one message", async () => {
    const clock = { t: T0 + HOUR }; // clock one hour ahead at the first tap
    let sent = 0;
    const em = new EmergencyOutbox({
      store: new MemoryStore<EmergencyMessage>(),
      now: () => clock.t,
      send: async () => {
        sent += 1;
        return { type: "sent" };
      },
      policy: { claimRenewMs: 0 },
    });
    const a = await em.write("Trapped at the bridge");
    clock.t = T0 + MIN; // the network corrects the clock
    const b = await em.write("Trapped at the bridge");
    expect(b.duplicate).toBe(true);
    expect(b.held).toBe(true); // the first one waits for the person: its age is unknown
    expect(b.item.key).toBe(a.item.key);
    await em.sendAll();
    await em.outbox.flush();
    expect(sent).toBe(1);
  });

  it("different words after the clock was set back are still two messages", async () => {
    const clock = { t: T0 + HOUR };
    const em = new EmergencyOutbox({
      store: new MemoryStore<EmergencyMessage>(),
      now: () => clock.t,
      send: async () => ({ type: "sent" }),
      policy: { claimRenewMs: 0 },
    });
    await em.write("Trapped at the bridge");
    clock.t = T0 + MIN;
    const b = await em.write("Water rising at the school");
    expect(b.duplicate).toBe(false);
  });
});
