/**
 * Flushes the outbox on React Native: when started, when `kick()` is called
 * (after `add`), when the network comes back, when the app returns to the
 * foreground, and on a backoff while items keep failing.
 *
 * HoldSend does not depend on NetInfo or AppState; pass in subscribe
 * functions so you choose the libraries:
 *
 *   startNativeAutoFlush(outbox, {
 *     owner: user.id,
 *     onConnectivityChange: (cb) => NetInfo.addEventListener((s) => cb(Boolean(s.isConnected))),
 *     onForeground: (cb) => AppState.addEventListener("change", (s) => s === "active" && cb()).remove,
 *   });
 *
 * About sending while the app is closed: iOS gives apps no reliable way to
 * run on reconnect. Android can, through a background task library. Tell
 * people the truth: on iOS, what is waiting is sent the next time the app is
 * open with a connection.
 */
import { createFlushScheduler, type FlushReport, type FlushScheduler, type Outbox } from "@holdsend/core";

/** Stops a listener started by `onConnectivityChange` or `onForeground`. */
export type Unsubscribe = () => void;

export interface NativeAutoFlushOptions {
  owner?: string;
  /** Subscribe to connectivity; call the listener with true when connected. Returns an unsubscribe. */
  onConnectivityChange?: (listener: (connected: boolean) => void) => Unsubscribe;
  /** Subscribe to the app coming to the foreground. Returns an unsubscribe. */
  onForeground?: (listener: () => void) => Unsubscribe;
  backoffMs?: number[];
  onReport?: (report: FlushReport | "skipped") => void;
  onError?: (err: unknown) => void;
}

/**
 * What `startNativeAutoFlush` returns: `kick()` and `stop()`.
 * @deprecated Use `FlushScheduler` from `@holdsend/core`, the same shape. This name stays until 2.0.
 */
export type NativeAutoFlusher = FlushScheduler;

export function startNativeAutoFlush<P>(outbox: Outbox<P>, options: NativeAutoFlushOptions = {}): NativeAutoFlusher {
  let connected = true;
  let stopped = false;
  const scheduler = createFlushScheduler({
    flush: () => outbox.flush(options.owner),
    isOnline: () => connected,
    ...(options.backoffMs ? { backoffMs: options.backoffMs } : {}),
    ...(options.onReport ? { onReport: options.onReport } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  });

  const unsubscribes: Unsubscribe[] = [];
  if (options.onConnectivityChange) {
    unsubscribes.push(
      options.onConnectivityChange((isConnected) => {
        const cameBack = isConnected && !connected;
        connected = isConnected;
        // Backoff set while the network was down says nothing now: make those items due, then send.
        // A failed reconnected() (a store error) goes to onError; the flush still runs.
        if (cameBack && !stopped) {
          void outbox
            .reconnected(options.owner)
            .catch((err: unknown) => {
              try {
                options.onError?.(err);
              } catch {
                // An onError that throws must not stop the flush.
              }
            })
            .then(() => scheduler.kick());
        }
      }),
    );
  }
  if (options.onForeground) unsubscribes.push(options.onForeground(() => scheduler.kick()));
  scheduler.kick();

  return {
    kick: () => scheduler.kick(),
    stop() {
      stopped = true;
      scheduler.stop();
      for (const unsubscribe of unsubscribes) {
        try {
          unsubscribe();
        } catch {
          /* already removed */
        }
      }
    },
  };
}
