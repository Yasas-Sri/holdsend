import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ancestorsOf, readDraft, type DraftUpdate } from "../src/drafts.js";

const D = "d1";
let n = 0;
const u = (rev: number, baseRev: number | null, extra: Partial<DraftUpdate<string>> = {}): DraftUpdate<string> => ({
  id: `u${rev}-${n++}`,
  draftId: D,
  rev,
  baseRev,
  reason: "edit",
  payload: `text ${rev}`,
  ...extra,
});

describe("readDraft scenarios", () => {
  it("an empty log has no head and no conflict", () => {
    const s = readDraft([], D);
    expect(s.heads).toEqual([]);
    expect(s.latest).toBeNull();
    expect(s.conflicted).toBe(false);
  });

  it("a straight line of edits has one head", () => {
    const a = u(1, null);
    const b = u(2, 1);
    const c = u(3, 2);
    const s = readDraft([c, a, b], D);
    expect(s.heads.map((h) => h.id)).toEqual([c.id]);
    expect(s.conflicted).toBe(false);
    expect(s.unresolved).toEqual([]);
  });

  it("two edits on the same base are two heads, and both are kept", () => {
    const a = u(1, null);
    const phone = u(2, 1);
    const laptop = u(3, 1);
    const s = readDraft([a, phone, laptop], D);
    expect(s.conflicted).toBe(true);
    expect(s.unresolved.map((h) => h.id)).toEqual([phone.id, laptop.id]);
    expect(s.latest?.id).toBe(laptop.id);
  });

  it("a resolving update that names every head closes the conflict", () => {
    const a = u(1, null);
    const phone = u(2, 1);
    const laptop = u(3, 1);
    const fix = u(4, 3, { reason: "resolve", resolves: [phone.id, laptop.id] });
    const s = readDraft([a, phone, laptop, fix], D);
    expect(s.conflicted).toBe(false);
    expect(s.heads.map((h) => h.id)).toEqual([fix.id]);
  });

  it("a resolve that names only some heads leaves the others open", () => {
    const a = u(1, null);
    const x = u(2, 1);
    const y = u(3, 1);
    const z = u(4, 1);
    const fix = u(5, 4, { reason: "resolve", resolves: [x.id] });
    const s = readDraft([a, x, y, z, fix], D);
    expect(s.heads.map((h) => h.id)).toEqual([y.id, fix.id]);
    expect(s.conflicted).toBe(true);
  });

  it("an edit made after seeing the conflict, but not resolving it, does not hide the other head", () => {
    const a = u(1, null);
    const x = u(2, 1);
    const y = u(3, 1);
    const more = u(4, 3);
    const s = readDraft([a, x, y, more], D);
    expect(s.heads.map((h) => h.id)).toEqual([x.id, more.id]);
  });

  it("two devices starting the same draft are a conflict, not a loss", () => {
    const s = readDraft([u(1, null), u(2, null)], D);
    expect(s.conflicted).toBe(true);
  });

  it("a retried update (same id) counts once", () => {
    const a = u(1, null);
    const s = readDraft([a, { ...a, rev: 2 }, a], D);
    expect(s.log.count).toBe(1);
    expect(s.log.repeats).toBe(2);
    expect(s.conflicted).toBe(false);
  });

  it("a delete edit next to a normal edit keeps the draft alive as a conflict", () => {
    const a = u(1, null);
    const del = u(2, 1, { reason: "delete" });
    const edit = u(3, 1);
    const s = readDraft([a, del, edit], D);
    expect(s.unresolved.map((h) => h.reason).sort()).toEqual(["delete", "edit"]);
  });

  it("unknown or impossible references are reported and never throw or form a cycle", () => {
    const a = u(1, 99);
    const b = u(2, 5);
    const c = u(3, 3);
    const d = u(4, 1, { resolves: ["nope"] });
    const s = readDraft([a, b, c, d], D);
    expect(s.log.dangling.length).toBe(4);
    // a (rev 1, bad base), b (rev 2, base rev 5 is later) and c (rev 3, base is itself) are loose;
    // d (rev 4) rests on a.
    expect(s.heads.map((h) => h.id).sort()).toEqual([b.id, c.id, d.id].sort());
  });

  it("a device's own second offline edit, naming the first by id, is one line not a conflict", () => {
    const a = u(1, null);
    const e1 = u(2, 1);
    const e2 = u(3, 1, { baseId: e1.id });
    expect(readDraft([a, e1, e2], D).heads.map((h) => h.id)).toEqual([e2.id]);
  });

  it("equal revisions are ordered by id, whatever the input order", () => {
    const a = u(1, null, { id: "a" });
    const x = u(2, 1, { id: "x" });
    const y = u(2, 1, { id: "y" });
    const c = u(3, 2, { id: "c" });
    const one = readDraft([a, x, y, c], D);
    const two = readDraft([a, y, x, c], D);
    expect(two).toEqual(one);
    expect(ancestorsOf([a, y, x, c], "c", D)).toEqual(ancestorsOf([a, x, y, c], "c", D));
  });

  it("ancestorsOf follows readDraft when an id repeats at another revision", () => {
    const a = u(1, null);
    const again = { ...a, rev: 2 };
    const b = u(3, 2);
    const log = [a, again, b];
    const s = readDraft(log, D);
    expect(s.log.dangling.length).toBe(1);
    expect(s.heads.map((h) => h.id)).toEqual([a.id, b.id]);
    expect(ancestorsOf(log, b.id, D).map((x) => x.id)).toEqual([b.id]);
  });

  it("ancestorsOf can be limited to one draft", () => {
    const a = u(1, null);
    const other = { ...u(2, 1), draftId: "d2" };
    expect(ancestorsOf([a, other], other.id, D)).toEqual([]);
  });

  it("mutual resolves cannot make a cycle", () => {
    const a = u(1, null);
    const x = u(2, 1, { id: "x", resolves: ["y"] });
    const y = u(3, 1, { id: "y", resolves: ["x"] });
    const s = readDraft([a, x, y], D);
    expect(s.heads.map((h) => h.id)).toEqual(["y"]);
    expect(s.log.dangling).toEqual([{ id: "x", ref: "y" }]);
  });

  it("ignores other drafts and the order of the input", () => {
    const a = u(1, null);
    const b = u(2, 1);
    const other = { ...u(3, null), draftId: "d2" };
    expect(readDraft([other, b, a], D).heads.map((h) => h.id)).toEqual([b.id]);
    expect(readDraft([b, other, a], D)).toEqual(readDraft([a, b, other], D));
  });

  it("written time never changes the outcome", () => {
    const a = u(1, null);
    const x = u(2, 1, { writtenAt: 9_000 });
    const y = u(3, 1, { writtenAt: 1_000 });
    const s = readDraft([a, x, y], D);
    expect(s.latest?.id).toBe(y.id);
    expect(s.heads.map((h) => h.id)).toEqual([x.id, y.id]);
  });
});

// ---- fault-injection suite: devices, offline periods, lost answers, retries ----

type Act = { t: string; dev: number; lose?: boolean };
type Sim = { log: DraftUpdate<string>[]; ids: string[]; parents: Map<string, string[]>; resolves: number; conflicts: number };

const action = fc.oneof(
  fc.record({ t: fc.constant("edit"), dev: fc.nat(2) }),
  fc.record({ t: fc.constant("sync"), dev: fc.nat(2), lose: fc.boolean() }),
  fc.record({ t: fc.constant("retry"), dev: fc.nat(2) }),
  fc.record({ t: fc.constant("resolve"), dev: fc.nat(2) }),
);

/**
 * Three devices and a server. The server appends every arrival, retries too
 * (it does not de-duplicate; the reader must). The simulation records each
 * update's true parents itself, so the check does not depend on the code under test.
 */
function simulate(acts: Act[]): Sim {
  const log: DraftUpdate<string>[] = [];
  const first = new Map<string, DraftUpdate<string>>();
  const parents = new Map<string, string[]>();
  const devs = [0, 1, 2].map(() => ({ seenRev: null as number | null, seenIds: [] as string[], queue: [] as DraftUpdate<string>[], sent: [] as DraftUpdate<string>[] }));
  let id = 0;
  let resolves = 0;
  let conflicts = 0;
  const receive = (up: DraftUpdate<string>) => {
    const copy = { ...up, rev: log.length + 1 };
    log.push(copy);
    if (!first.has(up.id)) first.set(up.id, copy);
  };
  const headsNow = () => readDraft(log, D);
  for (const a of acts) {
    const d = devs[a.dev]!;
    if (a.t === "edit") {
      const prev = d.queue[d.queue.length - 1];
      const up: DraftUpdate<string> = { id: `w${id++}`, draftId: D, rev: 0, baseRev: d.seenRev, ...(prev ? { baseId: prev.id } : {}), reason: "edit", payload: "x" };
      parents.set(up.id, prev ? [prev.id] : d.seenRev === null ? [] : [[...first.values()].find((f) => f.rev === d.seenRev)!.id]);
      d.queue.push(up);
    } else if (a.t === "retry") {
      for (const q of d.sent) receive(q);
    } else if (a.t === "sync") {
      for (const q of d.queue.splice(0)) {
        d.sent.push(q);
        receive(q);
      }
      if (!a.lose) {
        const last = [...first.values()].pop();
        d.seenRev = last ? last.rev : null;
        d.seenIds = [...first.keys()];
      }
    } else if (a.t === "resolve") {
      // A person on this device settles the heads this device can see.
      const seen = readDraft(log.filter((x) => d.seenIds.includes(x.id)), D);
      if (seen.conflicted) {
        resolves++;
        const up: DraftUpdate<string> = { id: `w${id++}`, draftId: D, rev: 0, baseRev: seen.latest!.rev, reason: "resolve", resolves: seen.heads.map((h) => h.id), payload: "chosen by a person" };
        parents.set(up.id, [...seen.heads.map((h) => h.id), [...first.values()].find((f) => f.rev === seen.latest!.rev)!.id]);
        d.sent.push(up);
        receive(up);
      }
    }
    if (headsNow().conflicted) conflicts++;
  }
  return { log, ids: [...first.keys()], parents, resolves, conflicts };
}

/** The true heads by the simulation's own record. */
function trueHeads(sim: Sim): string[] {
  const hasChild = new Set(sim.ids.flatMap((x) => sim.parents.get(x) ?? []));
  return sim.ids.filter((x) => !hasChild.has(x)).sort();
}

describe("no edit is silently lost (fault injection)", () => {
  const runs = Number(process.env.HOLDSEND_RUNS ?? 300);
  const run = (read: typeof readDraft<string>) =>
    fc.assert(
      fc.property(fc.array(action, { minLength: 12, maxLength: 40 }), (acts) => {
        const sim = simulate(acts);
        const s = read(sim.log, D);
        // Every accepted edit is counted once, retries do not add copies.
        expect(s.log.count).toBe(sim.ids.length);
        expect(s.log.repeats).toBe(sim.log.length - sim.ids.length);
        // The open heads are exactly the true heads: no edit hidden, none invented.
        expect(s.heads.map((h) => h.id).sort()).toEqual(trueHeads(sim));
        expect(s.conflicted).toBe(trueHeads(sim).length > 1);
        // Every edit is reachable from a head.
        for (const id of sim.ids) expect(s.heads.some((h) => ancestorsOf(sim.log, h.id, D).some((x) => x.id === id))).toBe(true);
      }),
      { numRuns: runs },
    );

  it("the generator really reaches conflicts, resolves and retries", () => {
    const sims = fc.sample(fc.array(action, { minLength: 12, maxLength: 40 }), 300).map(simulate);
    expect(sims.filter((x) => x.conflicts > 0).length).toBeGreaterThan(30);
    expect(sims.filter((x) => x.resolves > 0).length).toBeGreaterThan(10);
    expect(sims.filter((x) => x.log.length > x.ids.length).length).toBeGreaterThan(30);
  });

  it("holds for the real readDraft", () => run(readDraft));

  it("fails for last-writer-wins", () => {
    const lww: typeof readDraft<string> = (log, draftId) => {
      const s = readDraft(log, draftId);
      return { ...s, heads: s.latest ? [s.latest] : [], conflicted: false, unresolved: [] };
    };
    expect(() => run(lww)).toThrow();
  });

  it("fails for a reader that counts a retry as a second edit", () => {
    const dup: typeof readDraft<string> = (log, draftId) => {
      const s = readDraft(log, draftId);
      return { ...s, log: { ...s.log, count: s.log.count + s.log.repeats, repeats: 0 } };
    };
    expect(() => run(dup)).toThrow();
  });

  it("fails for a reader that drops edits written on an older base", () => {
    const refuse: typeof readDraft<string> = (log, draftId) => {
      const all = [...log];
      // Keeps only an update whose base was the newest revision when it arrived.
      return readDraft(all.filter((x) => x.baseRev == null || x.baseRev === x.rev - 1), draftId);
    };
    expect(() => run(refuse)).toThrow();
  });

  it("fails for a reader that lets any update with 'resolves' close heads it did not name", () => {
    const sloppy: typeof readDraft<string> = (log, draftId) => {
      const s = readDraft(log, draftId);
      const resolver = s.heads.find((h) => h.resolves?.length);
      return resolver ? { ...s, heads: [resolver], conflicted: false, unresolved: [] } : s;
    };
    expect(() => run(sloppy)).toThrow();
  });
});

import { editLinks, resolveLinks } from "../src/drafts.js";

describe("device-side links", () => {
  it("a new draft has no base", () => {
    expect(editLinks(readDraft([], D), { writtenOn: null })).toEqual({ baseId: null, baseRev: null });
    expect(resolveLinks(readDraft([], D), { seenIds: [] })).toEqual({ baseId: null, baseRev: null, resolves: [] });
  });

  it("an edit sits on the latest head, or on this device's own unsent edit", () => {
    const a = u(1, null);
    const s = readDraft([a], D);
    expect(editLinks(s, { writtenOn: a })).toEqual({ baseId: a.id, baseRev: 1 });
    expect(editLinks(s, { writtenOn: { id: "mine-1", baseRev: 1 } })).toEqual({ baseId: "mine-1", baseRev: 1 });
    expect(editLinks(s, { writtenOn: { id: "mine-1" } })).toEqual({ baseId: "mine-1", baseRev: null });
  });

  it("two offline edits from one device stay one line", () => {
    const a = u(1, null);
    const first = u(2, null, { ...editLinks(readDraft([a], D), { writtenOn: a }) });
    const second = u(3, null, { ...editLinks(readDraft([a], D), { writtenOn: first }) });
    expect(second.baseRev).toBe(1); // first's base, in case first never arrives
    expect(readDraft([a, first, second], D).conflicted).toBe(false);
  });

  it("an edit does not close another head, a resolve closes the others", () => {
    const a = u(1, null);
    const phone = u(2, 1, { baseId: a.id });
    const laptop = u(3, 1, { baseId: a.id });
    const s = readDraft([a, phone, laptop], D);
    const edit = u(4, null, { ...editLinks(s, { writtenOn: laptop }) });
    expect(readDraft([a, phone, laptop, edit], D).conflicted).toBe(true);
    const links = resolveLinks(s, { chosenId: phone.id, seenIds: [phone.id, laptop.id] });
    expect(links).toEqual({ baseId: phone.id, baseRev: 2, resolves: [laptop.id] });
    const merged = u(5, null, { ...links, reason: "resolve" });
    const after = readDraft([a, phone, laptop, merged], D);
    expect(after.conflicted).toBe(false);
    expect(after.heads.map((h) => h.id)).toEqual([merged.id]);
  });

  it("an unknown chosen id throws instead of starting a new root", () => {
    const a = u(1, null);
    expect(() => resolveLinks(readDraft([a], D), { chosenId: "nope", seenIds: [a.id, "nope"] })).toThrow(/not an open head/);
    expect(resolveLinks(readDraft([], D), { seenIds: [] })).toEqual({ baseId: null, baseRev: null, resolves: [] });
  });

  it("resolveLinks closes only the heads the person saw", () => {
    const a = u(1, null);
    const b = u(2, 1, { baseId: a.id });
    const c = u(3, 1, { baseId: a.id });
    const z = u(4, 1, { baseId: a.id });
    const links = resolveLinks(readDraft([a, b, c, z], D), { chosenId: b.id, seenIds: [b.id, c.id] });
    expect(links.resolves).toEqual([c.id]);
  });

  it("a lost baseId falls back to baseRev", () => {
    const a = u(1, null);
    const x = u(2, null, { baseId: "ghost", baseRev: 1 });
    expect(readDraft([a, x], D).conflicted).toBe(false);
  });

  it("editLinks takes the revision from the log once the log shows the update", () => {
    const a = u(1, null);
    const mine = u(2, 1, { baseId: a.id });
    const s = readDraft([a, mine], D);
    expect(editLinks(s, { writtenOn: { id: mine.id, baseRev: 1 } })).toEqual({ baseId: mine.id, baseRev: 2 });
    expect(editLinks(s, { writtenOn: { id: "unsent", baseRev: 2 } })).toEqual({ baseId: "unsent", baseRev: 2 });
  });

  // Review before 0.3.0 (2026-11-30, decision 0025).
  it("an edit sits on the update its text came from, not on a head that arrived since", () => {
    const a = u(1, null);
    const b = u(2, 1, { baseId: a.id }); // another device, while this one was typing on a
    const s = readDraft([a, b], D);
    expect(s.latest?.id).toBe(b.id);
    const links = editLinks(s, { writtenOn: a });
    expect(links).toEqual({ baseId: a.id, baseRev: null });
    const edit = u(3, null, { ...links });
    const after = readDraft([a, b, edit], D);
    expect(after.conflicted).toBe(true); // b is not silently replaced
    expect(after.heads.map((h) => h.id)).toEqual([b.id, edit.id]);
  });

  it("editLinks needs to be told what the text came from", () => {
    expect(() => editLinks(readDraft([], D), undefined as never)).toThrow(/writtenOn/);
    expect(() => editLinks(readDraft([], D), {} as never)).toThrow(/writtenOn/);
  });

  it("resolveLinks without a chosen head builds on the newest head the person saw, never an unseen one", () => {
    const a = u(1, null);
    const x = u(2, 1, { baseId: a.id });
    const y = u(3, 1, { baseId: a.id });
    const n = u(4, 2, { baseId: x.id }); // another device, after the screen was drawn
    const s = readDraft([a, x, y, n], D);
    expect(s.latest?.id).toBe(n.id);
    const links = resolveLinks(s, { seenIds: [x.id, y.id] });
    // x is no longer open (n sits on it), so the newest seen open head is y; n stays open.
    expect(links).toEqual({ baseId: y.id, baseRev: 3, resolves: [] });
    expect(resolveLinks(readDraft([a, x, y], D), { seenIds: [x.id, y.id] })).toEqual({ baseId: y.id, baseRev: 3, resolves: [x.id] });
    const merged = u(5, null, { ...links, reason: "resolve" });
    expect(readDraft([a, x, y, n, merged], D).heads.map((h) => h.id)).toEqual([n.id, merged.id]);
  });

  it("resolveLinks throws when nothing the person saw is still open, or the choice was not on screen", () => {
    const a = u(1, null);
    const x = u(2, 1, { baseId: a.id });
    const y = u(3, 1, { baseId: a.id });
    const s = readDraft([a, x, y], D);
    expect(() => resolveLinks(s, { seenIds: [a.id] })).toThrow(/none of the heads/);
    expect(() => resolveLinks(s, { chosenId: x.id, seenIds: [y.id] })).toThrow(/not an open head the person saw/);
    expect(() => resolveLinks(s, undefined as never)).toThrow(/seenIds/);
  });

  it("an own edit that never arrives leaves the next edit on its base revision, not a new root", () => {
    const a = u(1, null);
    const lost = { id: "lost", baseRev: 1 }; // discarded, or refused by the server
    const next = u(2, null, { ...editLinks(readDraft([a], D), { writtenOn: lost }) });
    expect(next.baseId).toBe("lost");
    expect(readDraft([a, next], D).conflicted).toBe(false);
  });

  it("the state survives JSON, so a server can send it and the device can use it", () => {
    const a = u(1, null);
    const s = JSON.parse(JSON.stringify(readDraft([a], D))) as ReturnType<typeof readDraft>;
    expect(s.ids).toEqual([a.id]);
    expect(editLinks(s, { writtenOn: { id: "unsent", baseRev: 1 } })).toEqual({ baseId: "unsent", baseRev: 1 });
  });

  it("readDraft and ancestorsOf require the draft id", () => {
    expect(() => readDraft([], undefined as never)).toThrow(/draftId is required/);
    expect(() => ancestorsOf([], "x", undefined as never)).toThrow(/draftId is required/);
  });
});
