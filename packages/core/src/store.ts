/**
 * Where the outbox keeps its items.
 *
 * The one hard requirement: `update` is ATOMIC with respect to every other
 * writer of the same outbox (other calls in this context, other tabs, a
 * service worker). Read, change, write, as one step. Platform packages provide
 * stores that keep this promise (IndexedDB transactions plus a cross-tab lock
 * on the web, a serialised queue on React Native).
 *
 * A store keeps its own copies: it must not hold on to the item objects it is
 * given, or hand out objects it keeps, since callers may change them.
 *
 * `fn` given to `update` is synchronous: a store must not wait for anything
 * between running it and saving what it left.
 *
 * Order is not part of the contract: `read` and `update` may give items in
 * any order. The outbox sorts by written time where order matters; items
 * written in the same millisecond keep the order the store gives. The outbox
 * never leaves two items with the same key, so a store may index items by key.
 * test/store-contract.ts in the repository checks the copy, atomicity and
 * throw rules; copy it to test a store of your own.
 *
 * Items must survive app close, force-close and reload. A store that knows it
 * cannot promise that (memory only, blocked storage) must say so through
 * `isDurable`, so the app can warn the person before they close it. Some
 * cases cannot be detected: a private browser window usually reports true,
 * and some browsers clear a site's storage after a long time unused.
 */
import type { OutboxItem } from "./types.js";

export interface Store<P = unknown> {
  /** A snapshot of all items. */
  read(): Promise<OutboxItem<P>[]>;
  /**
   * Runs `fn` on the current items and saves whatever it leaves in the array,
   * as one atomic step. Returns what `fn` returns. If `fn` throws, nothing is
   * saved. If the save fails (a full disk, a closed database), `update`
   * rejects: it must never resolve without having saved, since the outbox
   * tells the app an item is kept once `update` resolves.
   */
  update<T>(fn: (items: OutboxItem<P>[]) => T): Promise<T>;
  /** False when items are known not to survive the app being closed (see above for what cannot be detected). */
  isDurable(): Promise<boolean>;
}

/** A deep copy of a plain JSON value. */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * An in-memory store. Atomic within one JS context. NOT durable: use it for
 * tests, or as the honest fallback when no durable storage exists.
 *
 * Items are deep-copied on the way in and out, so callers can never change
 * stored state by holding on to a returned object (the same behaviour as a
 * real serialising store).
 */
export class MemoryStore<P = unknown> implements Store<P> {
  private items: OutboxItem<P>[];
  private chain: Promise<unknown> = Promise.resolve();

  constructor(initial: OutboxItem<P>[] = []) {
    this.items = clone(initial);
  }

  read(): Promise<OutboxItem<P>[]> {
    return this.chain.then(() => clone(this.items));
  }

  update<T>(fn: (items: OutboxItem<P>[]) => T): Promise<T> {
    const run = this.chain.then(() => {
      const working = clone(this.items);
      const result = fn(working);
      this.items = clone(working);
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  isDurable(): Promise<boolean> {
    return Promise.resolve(false);
  }
}
