/**
 * One draft edited on two devices: a pure function from the update log to the
 * draft's heads. It never merges text and never picks a winner. See
 * docs/decisions/0009-two-device-drafts.md.
 *
 *   import { readDraft } from "@holdsend/core/drafts";
 *
 * Every update stays in the log. An update has parents: the revision it was
 * based on (`baseRev`) and any updates it resolves. A head is an update that
 * no other update has as a parent. One head means no conflict. Two or more
 * heads mean two edits share an ancestor and a person has to settle them.
 */

/** One accepted edit, as the server stores it. */
export interface DraftUpdate<T = unknown> {
  /** Unique id of this update. It is also the outbox key, so a retry is the same update. */
  id: string;
  draftId: string;
  /** Revision number the server gave it on arrival (not a device clock). Higher means it arrived later. */
  rev: number;
  /** The revision the device had seen when it wrote this, or null/undefined for a new draft. */
  baseRev?: number | null;
  /**
   * The id of the update this one was written on top of. Preferred over `baseRev`
   * when set: a device's own second offline edit names its first edit, so the two
   * are one line, not a conflict.
   */
  baseId?: string | null;
  /** A short label set by the app: "edit", "resolve", "restore", "delete" and so on. */
  reason: string;
  /** For a resolving update: the ids of the updates it settles. */
  resolves?: readonly string[];
  /** When the person wrote it. Shown to help a person choose; never used to order or decide. */
  writtenAt?: number;
  payload?: T;
}

export interface DraftState<T = unknown> {
  /** True when more than one head is open. */
  conflicted: boolean;
  /** The open heads, lowest revision first. One entry when not conflicted, none for an empty log. */
  heads: DraftUpdate<T>[];
  /** The head with the highest revision. Show it by default, but only a person closes a conflict. */
  latest: DraftUpdate<T> | null;
  /** The heads to show side by side: all of them when conflicted, none otherwise. */
  unresolved: DraftUpdate<T>[];
  /** The ids of every update read, lowest revision first. A plain array, so the state survives JSON (a server can send it as is). */
  ids: string[];
  /** Diagnostics about the log, for logs and tests rather than screens. */
  log: DraftLogInfo;
}

/** What `readDraft` noticed about the log itself. Moved out of the top of `DraftState` in 0.3 (decision 0015). */
export interface DraftLogInfo {
  /** Updates read, after dropping repeats of an id. */
  count: number;
  /** Updates dropped because an earlier one had the same id (a retry). */
  repeats: number;
  /** References that point nowhere usable: an unknown, or not earlier, base or resolved id. Kept out of the graph, never an error. */
  dangling: { id: string; ref: string }[];
}

type Index<T> = { byId: Map<string, DraftUpdate<T>>; byRev: Map<number, DraftUpdate<T>>; repeats: number };

/** Same-draft updates, ordered by revision then id (so input order never matters), repeats of an id dropped. */
function index<T>(log: Iterable<DraftUpdate<T>>, draftId: string): Index<T> {
  if (typeof draftId !== "string") throw new TypeError("draftId is required: a log of several drafts would mix their revisions");
  const all = [...log].filter((u) => u.draftId === draftId);
  all.sort((a, b) => a.rev - b.rev || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byId = new Map<string, DraftUpdate<T>>();
  const byRev = new Map<number, DraftUpdate<T>>();
  let repeats = 0;
  for (const u of all) {
    if (byId.has(u.id)) {
      repeats++;
      continue;
    }
    byId.set(u.id, u);
    if (!byRev.has(u.rev)) byRev.set(u.rev, u);
  }
  return { byId, byRev, repeats };
}

/** The parents of an update that exist and arrived earlier, plus the references that do not qualify. */
function parentsOf<T>(u: DraftUpdate<T>, ix: Index<T>): { ok: DraftUpdate<T>[]; bad: string[] } {
  const refs: [string, DraftUpdate<T> | undefined][] = [];
  const byId = u.baseId != null ? ix.byId.get(u.baseId) : undefined;
  if (u.baseId != null) refs.push([u.baseId, byId]);
  // A base id that names nothing usable falls back to the base revision, so a lost id is not a false second root.
  if (u.baseRev != null && !(byId && byId.rev < u.rev)) refs.push([`rev ${u.baseRev}`, ix.byRev.get(u.baseRev)]);
  for (const id of u.resolves ?? []) refs.push([id, ix.byId.get(id)]);
  const ok: DraftUpdate<T>[] = [];
  const bad: string[] = [];
  // A parent must be a different update that arrived earlier, so no cycle can form.
  for (const [ref, p] of refs) {
    if (p && p.rev < u.rev) ok.push(p);
    else bad.push(ref);
  }
  return { ok, bad };
}

/**
 * Reads one draft's log. Updates for other drafts are ignored (`draftId` is
 * required, so a `baseRev` never matches another draft's revision). Order of
 * the input does not matter. A repeated id keeps the one that arrived first.
 * Updates with the same revision are ordered by id.
 */
export function readDraft<T = unknown>(log: Iterable<DraftUpdate<T>>, draftId: string): DraftState<T> {
  const ix = index(log, draftId);
  const hasChild = new Set<string>();
  const dangling: { id: string; ref: string }[] = [];
  for (const u of ix.byId.values()) {
    const { ok, bad } = parentsOf(u, ix);
    for (const p of ok) hasChild.add(p.id);
    for (const ref of bad) dangling.push({ id: u.id, ref });
  }
  const heads = [...ix.byId.values()].filter((u) => !hasChild.has(u.id));
  const conflicted = heads.length > 1;
  return {
    conflicted,
    heads,
    latest: heads.length ? heads[heads.length - 1]! : null,
    unresolved: conflicted ? heads : [],
    ids: [...ix.byId.keys()],
    log: { count: ix.byId.size, repeats: ix.repeats, dangling },
  };
}

/**
 * Every update of draft `draftId` that leads to `head` through parents, itself
 * included, by the same rules as `readDraft`.
 */
export function ancestorsOf<T = unknown>(log: Iterable<DraftUpdate<T>>, head: string, draftId: string): DraftUpdate<T>[] {
  const ix = index(log, draftId);
  const seen = new Set<string>();
  const stack = [ix.byId.get(head)];
  while (stack.length) {
    const u = stack.pop();
    if (!u || seen.has(u.id)) continue;
    seen.add(u.id);
    stack.push(...parentsOf(u, ix).ok);
  }
  return [...seen].map((id) => ix.byId.get(id)!).sort((a, b) => a.rev - b.rev || (a.id < b.id ? -1 : 1));
}

/** The fields a device sets on a new update. The app adds `id`, `draftId`, `reason`, `writtenAt` and `payload`. */
export interface DraftLinks {
  baseId: string | null;
  baseRev: number | null;
  resolves?: string[];
}

/** What a new edit was written on. */
export interface EditBase {
  /**
   * The update whose text the person edited: the head the screen was filled
   * from, or this device's own update that the log may not show yet (an edit
   * still in the outbox), so its offline edits stay one line. Pass the update
   * itself. `null` for the first edit of a new draft.
   */
  writtenOn: { id: string; baseRev?: number | null } | null;
}

/** Which heads a person settled. */
export interface ResolveChoice {
  /** The head the person kept or wrote on. Default: the newest head in `seenIds`. */
  chosenId?: string;
  /**
   * The heads the person saw side by side when they chose (for a combined
   * version: the heads its text was made from). Only these are closed; a head
   * that arrived since stays open for the next look.
   */
  seenIds: readonly string[];
}

/**
 * Links for a normal edit: it sits on `writtenOn`, the update the person's text
 * came from, never on a head the person did not load. If another device wrote
 * on that update meanwhile, the result is a conflict a person sees, not a
 * version that silently replaces theirs. When `writtenOn` is this device's own
 * update and the log does not show it, the edit names it and falls back to its
 * `baseRev` if the server never stores it (discarded, or refused); without a
 * `baseRev` the edit then starts a second line, which shows as a conflict. It
 * does not close any head: only `resolveLinks` does.
 */
export function editLinks<T>(state: DraftState<T>, base: EditBase): DraftLinks {
  if (!base || base.writtenOn === undefined) throw new TypeError("editLinks: pass { writtenOn }, the update the text came from, or null for a new draft");
  const on = base.writtenOn;
  if (on === null) return { baseId: null, baseRev: null };
  const head = state.heads.find((h) => h.id === on.id);
  if (head) return { baseId: head.id, baseRev: head.rev };
  // In the log but no longer a head: the id is enough (its own baseRev is not this edit's base).
  // Not in the log: this device's own unsent update, whose baseRev is the fallback.
  return { baseId: on.id, baseRev: state.ids.includes(on.id) ? null : (on.baseRev ?? null) };
}

/**
 * Links for an update a person writes to settle a conflict: it sits on the
 * chosen head and resolves every other open head the person saw. Call it only
 * after a person has seen the heads side by side and chosen or combined them.
 * Without `chosenId` it sits on the newest open head in `seenIds`, never on a
 * head nobody saw. Throws when `chosenId` is not an open head the person saw,
 * or when none of `seenIds` is still open (look again). With no heads it
 * resolves nothing.
 */
export function resolveLinks<T>(state: DraftState<T>, choice: ResolveChoice): DraftLinks {
  if (!choice || !Array.isArray(choice.seenIds)) throw new TypeError("resolveLinks: pass { seenIds }, the heads the person saw");
  if (!state.heads.length) return { baseId: null, baseRev: null, resolves: [] };
  const seen = new Set(choice.seenIds);
  const open = state.heads.filter((h) => seen.has(h.id));
  const base = choice.chosenId === undefined ? open[open.length - 1] : open.find((h) => h.id === choice.chosenId);
  if (!base) throw new Error(choice.chosenId === undefined ? "resolveLinks: none of the heads the person saw is still open" : `resolveLinks: ${choice.chosenId} is not an open head the person saw`);
  // Only heads the person saw are closed; one that arrived since stays open for the next look.
  return { baseId: base.id, baseRev: base.rev, resolves: open.filter((h) => h.id !== base.id).map((h) => h.id) };
}
