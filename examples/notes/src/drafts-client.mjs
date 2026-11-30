// The drafts page: one draft edited on more than one device. Each edit is an
// outbox item. The page reads the server's log with readDraft; when two edits
// share a base it shows every open version and a person chooses. Nothing is
// merged for them and nothing is dropped.
import { Outbox } from "@holdsend/core";
import { editLinks, readDraft, resolveLinks } from "@holdsend/core/drafts";
import { SenderLock, createWebStore, startAutoFlush } from "@holdsend/web";
import { DRAFTS_LOCK, DRAFTS_NAME, sendDraftUpdate } from "./send.mjs";
import { demoUser } from "./session.mjs";

const $ = (id) => document.getElementById(id);

const DRAFT_ID = "shared";
const owner = demoUser();
const isOnline = () => navigator.onLine !== false;

const store = await createWebStore({ name: DRAFTS_NAME });
const outbox = new Outbox({ store, send: sendDraftUpdate, isOnline });

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const child of children) node.append(child);
  return node;
}

const when = (ms) => (ms ? new Date(ms).toLocaleString() : "unknown time");
const notice = (text) => {
  $("notice").textContent = text;
};

/** The server's log, kept on this device so the page also opens offline. */
const LOG_KEY = `holdsend-notes-draft-log:${owner}`;
let log = [];
try {
  const saved = JSON.parse(localStorage.getItem(LOG_KEY) ?? "[]");
  if (Array.isArray(saved)) log = saved;
} catch {
  /* start empty */
}

const maxRev = (list) => list.reduce((m, u) => Math.max(m, u.rev), 0);
let refreshSeq = 0;

async function refreshLog() {
  if (!isOnline()) return;
  const mySeq = ++refreshSeq;
  try {
    const res = await fetch(`/api/drafts/${DRAFT_ID}`, { headers: { "x-demo-user": owner }, cache: "no-store" });
    if (!res.ok) return;
    const updates = (await res.json()).updates;
    // An older answer that arrives last must not replace a newer one.
    if (mySeq < refreshSeq && maxRev(updates) <= maxRev(log)) return;
    if (maxRev(updates) < maxRev(log)) return;
    log = updates;
    try {
      localStorage.setItem(LOG_KEY, JSON.stringify(log));
    } catch {
      /* storage full or blocked: the page still works while it is open */
    }
  } catch {
    /* offline: keep the last log */
  }
}

/** This device's own updates that the server has not shown yet, oldest first. */
async function pending() {
  const known = new Set(log.map((u) => u.id));
  return (await outbox.list()).filter((e) => e.item.owner === owner && e.item.kind === "draft.update" && !known.has(e.item.key));
}

/**
 * Own updates added in this page that the log does not show yet. An update
 * leaves the outbox when it is sent, a moment before the log is read again;
 * until the log has it, it still counts as this device's latest edit, so a
 * quick second edit sits on it (not on a stale head) and nobody settles twice.
 * An entry that is in neither the outbox nor the log for 10 s is dropped
 * (discarded or lost), so it cannot block forever.
 */
const unconfirmed = new Map(); // key -> { reason, baseRev, text, writtenAt, seenQueued }
async function syncUnconfirmed() {
  const known = new Set(log.map((u) => u.id));
  const queued = new Set((await pending()).map((e) => e.item.key));
  const now = Date.now();
  for (const [key, info] of unconfirmed) {
    if (known.has(key)) unconfirmed.delete(key);
    else if (queued.has(key)) info.seenQueued = now;
    else if (now - info.seenQueued > 10_000) unconfirmed.delete(key);
  }
}
/**
 * This device's newest own update the log does not show, from the outbox
 * (survives a reload) or added in this page: `{ id, baseRev, text }`.
 * `baseRev` is the revision it was written on, so an edit on top of it falls
 * back to that revision if it never reaches the server.
 */
async function ownLatest() {
  const own = [...unconfirmed].map(([id, i]) => ({ id, baseRev: i.baseRev, text: i.text, writtenAt: i.writtenAt }));
  for (const { item } of await pending()) {
    if (!unconfirmed.has(item.key)) own.push({ id: item.key, baseRev: item.payload.baseRev ?? null, text: item.payload.payload.text, writtenAt: item.writtenAt });
  }
  own.sort((a, b) => a.writtenAt - b.writtenAt);
  return own.pop();
}
/** True while this device has an edit the log does not show, in the outbox or just sent. */
async function hasUnsent() {
  await syncUnconfirmed();
  return unconfirmed.size > 0 || (await pending()).length > 0;
}
let combinedFromIds = []; // the heads the combined box was filled from
const settlingNow = () => [...unconfirmed.values()].some((i) => i.reason === "resolve");

async function addUpdate({ reason, text, links }) {
  const writtenAt = Date.now();
  // The outbox key is the update id, so a retry is the same update.
  const item = await outbox.add("draft.update", { draftId: DRAFT_ID, ...links, reason, writtenAt, payload: { text } }, { owner, writtenAt });
  unconfirmed.set(item.key, { reason, baseRev: links.baseRev ?? null, text, writtenAt, seenQueued: Date.now() });
  return item;
}

async function act(fn) {
  try {
    notice((await fn()) ?? "");
  } catch (err) {
    notice(`That did not work: ${err instanceof Error ? err.message : String(err)}`);
  }
  flusher.kick();
  await render();
  document.body.dataset.saves = String(Number(document.body.dataset.saves ?? 0) + 1);
}

let composeTouched = false;
// The update the draft box was filled from, so an edit sits on what the person
// edited and never on a head that arrived while they typed.
let textFrom = null;
let combinedTouched = false;
let lastCombinedFrom = "";

async function render() {
  await syncUnconfirmed();
  const state = readDraft(log, DRAFT_ID);
  const waiting = await pending();
  const settling = settlingNow();

  // The draft box shows the newest text, unless the person has started typing.
  const own = await ownLatest();
  if (!composeTouched && document.activeElement !== $("text")) {
    $("text").value = own ? own.text : (state.latest?.payload?.text ?? "");
    textFrom = own ? { id: own.id, baseRev: own.baseRev } : state.latest ? { id: state.latest.id } : null;
  }

  const conflicted = state.conflicted && !settling;
  $("conflict").hidden = !conflicted;
  $("compose").hidden = conflicted;
  const onScreen = state.heads.map((h) => h.id); // what a "Keep" button below was drawn with
  if (conflicted) {
    $("conflict-note").textContent = `${state.heads.length} edits were made from the same earlier version, so both are kept. Choose one, or write a version that uses both. The others stay in the history.`;
    $("heads").replaceChildren(
      ...state.unresolved.map((head, n) =>
        el(
          "li",
          { "data-head": head.id },
          el("p", { class: "meta" }, `Version ${n + 1} · written ${when(head.writtenAt)} on the writer's clock · arrived as revision ${head.rev}`),
          el("p", { class: "note-text" }, head.payload?.text ?? ""),
          el(
            "button",
            { type: "button", "data-action": "keep", onclick: () => act(() => keep(head.id, onScreen)) },
            `Keep version ${n + 1}`,
          ),
        ),
      ),
    );
    const joined = state.unresolved.map((h) => h.payload?.text ?? "").join("\n\n---\n\n");
    // Refill only if the versions changed and the person has not typed.
    if (!combinedTouched && lastCombinedFrom !== joined) {
      $("combined").value = joined;
      lastCombinedFrom = joined;
      // What the combined text was made from: a head that arrives after this
      // is drawn above but is not in the text, so it must stay open.
      combinedFromIds = state.unresolved.map((h) => h.id);
    }
  } else {
    combinedTouched = false;
    lastCombinedFrom = "";
    combinedFromIds = [];
  }

  $("outbox-empty").hidden = waiting.length > 0;
  $("outbox").replaceChildren(
    ...waiting.map(({ item, status }) =>
      el(
        "li",
        { "data-status": status, "data-state": item.state, "data-last-attempt": item.lastAttempt ?? "", "data-reason": item.payload.reason },
        el("p", { class: "note-text" }, item.payload.payload.text),
        el("p", { class: "meta" }, `${item.payload.reason} · ${status === "stuck" ? "Stopped: the server did not take it." : "waiting to be sent"} · written ${when(item.writtenAt)}`),
        ...(status === "stuck"
          ? [
              el("button", { type: "button", "data-action": "retry", onclick: () => act(async () => void (await outbox.retry(item.key))) }, "Try again"),
              el("button", { type: "button", "data-action": "discard", onclick: () => act(async () => {
                  await outbox.discard(item.key);
                  unconfirmed.delete(item.key); // no longer this device's latest edit
                }) }, "Discard"),
            ]
          : []),
      ),
    ),
  );
  $("history-note").textContent = log.length === 0 ? "Nothing on the server yet." : `${log.length} edit${log.length === 1 ? "" : "s"}, all kept.`;
  $("history").replaceChildren(
    ...log.map((u) =>
      el(
        "li",
        { "data-id": u.id, "data-reason": u.reason },
        el("p", { class: "meta" }, `Revision ${u.rev} · ${u.reason} · written ${when(u.writtenAt)}${u.resolves?.length ? ` · settles ${u.resolves.length} other${u.resolves.length === 1 ? "" : "s"}` : ""}`),
        el("p", { class: "note-text" }, u.payload?.text ?? ""),
      ),
    ),
  );
  return state;
}

/** A person chose one version: base on it, close the others they saw when they clicked. */
async function keep(headId, seenIds) {
  if (await hasUnsent()) return "Your own edits are not on the server yet. Settle this after they are.";
  const state = readDraft(log, DRAFT_ID);
  const head = state.heads.find((h) => h.id === headId);
  if (!head) return "That version is no longer open. Look again.";
  await addUpdate({ reason: "resolve", text: head.payload?.text ?? "", links: resolveLinks(state, { chosenId: headId, seenIds }) });
  return "Saved your choice. It is sent when the connection allows.";
}

$("compose").addEventListener("submit", (event) => {
  event.preventDefault();
  void act(async () => {
    // Read the text and what it was filled from together, before any await:
    // a render during an await may refill both.
    const text = $("text").value;
    const from = textFrom;
    const state = readDraft(log, DRAFT_ID);
    // An edit sits on what the box was filled from: a head, or this device's
    // own unsent edit, so two offline edits from one phone are one line.
    const links = editLinks(state, { writtenOn: from });
    const item = await addUpdate({ reason: "edit", text, links });
    // If this edit never reaches the server, the next one falls back to the revision it was written on.
    const baseRev = links.baseRev ?? (links.baseId ? (log.find((u) => u.id === links.baseId)?.rev ?? null) : null);
    textFrom = { id: item.key, baseRev };
    composeTouched = false;
    return isOnline() ? "" : "Saved on this device. It is sent when the connection returns.";
  });
});

$("combine").addEventListener("submit", (event) => {
  event.preventDefault();
  void act(async () => {
    // Read the text and the heads it was made from together, before any await.
    const text = $("combined").value;
    const madeFrom = combinedFromIds;
    if (await hasUnsent()) return "Your own edits are not on the server yet. Settle this after they are.";
    const state = readDraft(log, DRAFT_ID);
    if (!state.conflicted) return "Nothing to settle any more.";
    if (!state.heads.some((h) => madeFrom.includes(h.id))) {
      // Keep what the person typed and add the versions open now, so the text
      // is made from them too, and let the person look again before saving.
      $("combined").value = [text, ...state.unresolved.map((h) => h.payload?.text ?? "")].join("\n\n---\n\n");
      combinedFromIds = state.unresolved.map((h) => h.id);
      lastCombinedFrom = state.unresolved.map((h) => h.payload?.text ?? "").join("\n\n---\n\n");
      combinedTouched = true;
      return "The versions changed since this text was made. The open ones are added below your text: look again, then save.";
    }
    await addUpdate({ reason: "resolve", text, links: resolveLinks(state, { seenIds: madeFrom }) });
    combinedTouched = false;
    return "Saved. It is sent when the connection allows.";
  });
});

$("text").addEventListener("input", () => {
  composeTouched = true;
});
$("combined").addEventListener("input", () => {
  combinedTouched = true;
});

const flusher = startAutoFlush(outbox, {
  owner,
  isOnline,
  lock: new SenderLock({ name: DRAFTS_LOCK }),
  onReport: (report) => {
    if (report !== "skipped" && report.sent > 0) void refreshLog().then(render);
    else void render();
  },
});
outbox.subscribe(() => void render());

function renderConnection() {
  $("connection").textContent = isOnline() ? "Online" : "Offline: edits are kept on this device.";
  $("connection").dataset.online = String(isOnline());
}
window.addEventListener("online", () => {
  renderConnection();
  void refreshLog().then(render);
});
window.addEventListener("offline", renderConnection);
// Another device's edits and other tabs change the draft; look again now and then.
setInterval(() => void refreshLog().then(render), 2000);

renderConnection();
await refreshLog();
await render();
document.body.dataset.ready = "true";
