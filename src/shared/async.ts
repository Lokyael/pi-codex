import { setTimeout as delay } from "node:timers/promises";

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}

export function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("Operation cancelled.", "AbortError");
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** Stop waiting even when the underlying operation ignores cancellation. */
export async function raceWithSignal<T>(task: Promise<T>, signal: AbortSignal, onAbort: () => unknown = () => signal.reason): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(onAbort());
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([cancelled, task]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export type TimeoutScope = {
  signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
};

/** Combine a caller signal with a wall-clock deadline while distinguishing timeout from caller abort. */
export function createTimeoutScope(
  callerSignal: AbortSignal,
  timeoutMs: number,
  timeoutError?: () => Error,
): TimeoutScope {
  const controller = new AbortController();
  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
    return { signal: controller.signal, timedOut: () => false, dispose() {} };
  }
  let expired = false;
  const onAbort = () => controller.abort(callerSignal.reason);
  callerSignal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    expired = true;
    controller.abort(timeoutError?.() ?? new DOMException(`Timed out after ${Math.round(timeoutMs / 1000)}s.`, "TimeoutError"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => expired,
    dispose() {
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", onAbort);
    },
  };
}
