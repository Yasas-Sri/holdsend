/**
 * Review 2026-12-04 (decision 0029): the device goes offline in the middle of
 * a flush. Synthetic data only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFlushScheduler, MemoryStore, Outbox, type AttemptOutcome } from "../src/index.js";
import { FakeServer } from "./fake-server.js";

type Payload = { text: string };

afterEach(() => {
  vi.useRealTimers();
});

describe("offline in the middle of a flush", () => {
  it("a request that reached the server before the connection dropped is finished with the same key, once", async () => {
    const server = new FakeServer();
    const clock = { t: 1_000_000 };
    let online = true;
    const keys: string[] = [];
    const outbox = new Outbox<Payload>({
      store: new MemoryStore(),
      now: () => clock.t,
      isOnline: () => online,
      policy: { claimRenewMs: 0 },
      send: async (item, { headers }) => {
        keys.push(headers["Idempotency-Key"]!);
        const answer = server.handle(headers, item.payload);
        if (item.payload.text === "first" && keys.length === 1) {
          // The server created it; the answer is lost as the device goes offline.
          online = false;
          throw new TypeError("Network request failed");
        }
        return answer.status === 201 || answer.status === 200 ? { type: "sent" } : { type: "retry", noAnswer: true };
      },
    });
    await outbox.add("post", { text: "first" });
    await outbox.add("post", { text: "second" });

    const report = await outbox.flush();
    expect(report).toMatchObject({ sent: 0, retry: 1, deferredOffline: true });
    // The second item was not tried while offline: nothing on it changed.
    const second = (await outbox.list()).find((e) => e.item.payload.text === "second")!.item;
    expect(second.attempts).toBe(0);
    expect(second.retryAt).toBeUndefined();
    expect(second.noAnswerSince).toBeUndefined();

    online = true;
    clock.t += 10 * 60_000;
    await outbox.flush();
    expect(await outbox.list()).toHaveLength(0);
    expect(server.created.map((r) => JSON.parse(r.body).text).sort()).toEqual(["first", "second"]);
    // The retry of "first" used the key of the attempt that was cut off.
    expect(keys.filter((k) => k === keys[0])).toHaveLength(2);
  });

  it("an attempt abandoned after its timeout, whose answer comes later, leaves one copy", async () => {
    vi.useFakeTimers();
    const server = new FakeServer();
    let late: (() => void) | undefined;
    let calls = 0;
    const outbox = new Outbox<Payload>({
      store: new MemoryStore(),
      policy: { claimRenewMs: 0, attemptTimeoutMs: 1_000 },
      send: (item, { headers }) => {
        calls += 1;
        if (calls === 1) {
          // The first request hangs on a dead link and reaches the server after the timeout.
          return new Promise<AttemptOutcome>((resolve) => {
            late = () => {
              server.handle(headers, item.payload);
              resolve({ type: "sent" });
            };
          });
        }
        const answer = server.handle(headers, item.payload);
        return Promise.resolve(answer.status === 201 || answer.status === 200 ? { type: "sent" } : { type: "retry", noAnswer: true });
      },
    });
    await outbox.add("post", { text: "hello" });
    const first = outbox.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await first).toMatchObject({ sent: 0, retry: 1 });
    late!();
    await vi.advanceTimersByTimeAsync(60_000);
    await outbox.sendNow();
    expect(server.created).toHaveLength(1);
    expect(await outbox.list()).toHaveLength(0);
  });

  it("the scheduler looks again when the outbox saw the device go offline but the scheduler did not", async () => {
    vi.useFakeTimers();
    let outboxOnline = false;
    let sent = 0;
    const outbox = new Outbox<Payload>({
      store: new MemoryStore(),
      // For example a reachability check that differs from the platform's
      // connectivity event, which never fired.
      isOnline: () => outboxOnline,
      policy: { claimRenewMs: 0 },
      send: async () => {
        sent += 1;
        return { type: "sent" };
      },
    });
    await outbox.add("post", { text: "waiting" });
    const s = createFlushScheduler({ flush: () => outbox.flush(), isOnline: () => true, backoffMs: [100] });
    s.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(0);
    outboxOnline = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toBe(1);
    s.stop();
  });

  it("a scheduler that is itself offline does not keep passing after a deferred pass", async () => {
    vi.useFakeTimers();
    let online = true;
    let passes = 0;
    const s = createFlushScheduler({
      flush: async () => {
        passes += 1;
        online = false;
        return { sent: 0, retry: 0, busy: 0, stuck: 0, deferredOffline: true };
      },
      isOnline: () => online,
      backoffMs: [100],
    });
    s.kick();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(passes).toBe(1);
    s.stop();
  });
});
