import { abortableDelay, abortError, isAbortError, raceWithSignal } from "../shared/async.ts";
import { errorMessage } from "../shared/values.ts";
import {
  CodexHttpError, type CodexRequestAuth, DEFAULT_USAGE_TIMEOUT_MS, fetchCodexUsage,
} from "./client.ts";
import type { UsageReport } from "./windows.ts";
import {
  ACTIVE_CACHE_TTL_MS, canRunPassiveRefresh, clampUnit, type CodexUsageCacheData, formatBackoffShort,
  getManualCooldownRemainingMs, type GlobalBackoffState, hasPendingRequest, INACTIVE_CACHE_TTL_MS,
  isActiveBackoff, isEntryStale, LONG_RUN_REFRESH_MS, REFRESH_BUSY, RefreshSkipped, UsageCacheStore,
} from "./store.ts";

const PASSIVE_PAUSE_MIN_MS = 1_500;
const PASSIVE_PAUSE_MAX_MS = 4_500;
export const CHECK_ALL_DELAY_MIN_MS = 4_000;
export const CHECK_ALL_DELAY_MAX_MS = 9_000;
type UsageCacheRuntimeOptions = {
  now?: () => number;
  random?: () => number;
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
};

function triangularDelayMs(random: () => number): number {
  const fraction = (clampUnit(random()) + clampUnit(random())) / 2;
  return Math.round(CHECK_ALL_DELAY_MIN_MS + fraction * (CHECK_ALL_DELAY_MAX_MS - CHECK_ALL_DELAY_MIN_MS));
}

function passivePauseDelayMs(random: () => number): number {
  return Math.round(PASSIVE_PAUSE_MIN_MS + clampUnit(random()) * (PASSIVE_PAUSE_MAX_MS - PASSIVE_PAUSE_MIN_MS));
}

type InFlightFetch = {
  controller: AbortController;
  promise: Promise<UsageReport>;
  waiters: number;
};

type ManualRefreshOutcome =
  | { status: "live"; report: UsageReport }
  | { status: "cooldown"; remainingMs: number }
  | { status: "backoff"; backoff: GlobalBackoffState }
  | { status: "error"; message: string };

type CheckAllAuthResolution =
  | { status: "ready"; auth: CodexRequestAuth }
  | { status: "expired"; message: string }
  | { status: "error"; message: string };

export type CheckAllAccountTarget = {
  accountKey: string;
  label: string;
  isActive: boolean;
  resolveAuth: () => Promise<CheckAllAuthResolution>;
};

type CheckAllAccountResult = {
  status: "cached" | "live" | "expired" | "skipped" | "error";
  message?: string;
};

export class CodexUsageController {
  readonly cacheStore: UsageCacheStore;
  private readonly inFlight = new Map<string, InFlightFetch>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly delay: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(cacheStore: UsageCacheStore = new UsageCacheStore(), options: UsageCacheRuntimeOptions = {}) {
    this.cacheStore = cacheStore;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.delay = options.delay ?? abortableDelay;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
  }

  hasInFlight(accountKey: string): boolean {
    for (const [key, entry] of this.inFlight) {
      if (key.startsWith(`${accountKey}:`) && !entry.controller.signal.aborted) return true;
    }
    return false;
  }

  async runPassiveRefresh(params: {
    accountKey: string;
    longRun?: boolean;
    signal: AbortSignal;
    isStillCurrent: () => boolean;
    resolveAuth: () => Promise<CodexRequestAuth | undefined>;
    onCacheRead?: (cache: CodexUsageCacheData) => void;
    onUpdated?: () => void;
  }): Promise<"updated" | "skipped" | "cancelled" | "failed"> {
    const { accountKey, signal } = params;
    const cancelled = () => signal.aborted || !params.isStillCurrent();
    const ttlMs = params.longRun ? LONG_RUN_REFRESH_MS : ACTIVE_CACHE_TTL_MS;
    try {
      if (cancelled()) return "cancelled";
      const initial = await this.cacheStore.readAsync(signal);
      if (cancelled()) return "cancelled";
      params.onCacheRead?.(initial);
      if (!canRunPassiveRefresh(initial, accountKey, this.now(), ttlMs)) return "skipped";

      await this.delay(passivePauseDelayMs(this.random), signal);
      if (cancelled()) return "cancelled";
      // Another process may have refreshed during the pause.
      const latest = await this.cacheStore.readAsync(signal);
      if (cancelled()) return "cancelled";
      if (!canRunPassiveRefresh(latest, accountKey, this.now(), ttlMs)) {
        params.onCacheRead?.(latest);
        return "skipped";
      }

      const auth = await params.resolveAuth();
      if (cancelled()) return "cancelled";
      if (!auth) return "skipped";
      await this.executeInFlight(accountKey, "passive", signal, auth, { ttlMs });
      if (cancelled()) return "cancelled";
      params.onUpdated?.();
      return "updated";
    } catch (error) {
      if (isAbortError(error) || cancelled()) return "cancelled";
      if (error instanceof RefreshSkipped) return "skipped";
      return "failed";
    }
  }

  /** Only a confirmed reset may bypass the per-account cooldown. */
  async manualRefresh(params: {
    accountKey: string;
    signal: AbortSignal;
    resolveAuth: () => Promise<CodexRequestAuth>;
    bypassCooldown?: boolean;
  }): Promise<ManualRefreshOutcome> {
    const cache = await this.cacheStore.readAsync(params.signal);
    const blocked = (data: CodexUsageCacheData, canJoin: boolean): ManualRefreshOutcome | undefined => {
      const at = this.now();
      const entry = data.accounts[params.accountKey];
      const backoff = isActiveBackoff(data, at);
      if (backoff) return { status: "backoff", backoff };
      if (canJoin) return;
      if (hasPendingRequest(data, at)) return { status: "error", message: REFRESH_BUSY };
      const remainingMs = getManualCooldownRemainingMs(entry, at, data.attempts?.[params.accountKey]);
      if (!params.bypassCooldown && remainingMs > 0) return { status: "cooldown", remainingMs };
    };
    const early = blocked(cache, this.hasInFlight(params.accountKey));
    if (early) return early;

    try {
      const auth = await params.resolveAuth();
      const report = await this.executeInFlight(params.accountKey, "manual", params.signal, auth, {
        bypassCooldown: params.bypassCooldown,
      });
      return { status: "live", report };
    } catch (error) {
      if (isAbortError(error) || params.signal.aborted) throw error;
      if (error instanceof RefreshSkipped) {
        const skipped = blocked(error.cache, false);
        if (skipped) return skipped;
      }
      return { status: "error", message: errorMessage(error) };
    }
  }

  /** Serial and cache-first. Resolve credentials again after each pause. */
  async checkAllAccounts(
    targets: readonly CheckAllAccountTarget[],
    signal: AbortSignal,
    onProgress?: (label: string) => void,
  ): Promise<CheckAllAccountResult[]> {
    const results: CheckAllAccountResult[] = [];
    let networkRequestsMade = 0;
    let circuitBrokenReason: string | undefined;

    for (const target of targets) {
      signal.throwIfAborted();
      onProgress?.(target.label);

      const { accountKey } = target;
      const ttlMs = target.isActive ? ACTIVE_CACHE_TTL_MS : INACTIVE_CACHE_TTL_MS;
      const prepare = async (cache: CodexUsageCacheData) => {
        signal.throwIfAborted();
        const now = this.now();
        if (!isEntryStale(cache.accounts[accountKey], ttlMs, now)) {
          results.push({ status: "cached" });
          return;
        }
        const backoff = isActiveBackoff(cache, now);
        if (backoff) circuitBrokenReason ??= formatBackoffShort(backoff, now);
        if (hasPendingRequest(cache, now) && !this.hasInFlight(accountKey)) circuitBrokenReason ??= REFRESH_BUSY;
        if (circuitBrokenReason) {
          results.push({ status: "skipped", message: circuitBrokenReason });
          return;
        }
        const resolved = await target.resolveAuth();
        signal.throwIfAborted();
        if (resolved.status === "ready") return resolved.auth;
        results.push(resolved);
      };
      const cache = await this.cacheStore.readAsync(signal);
      let auth = await prepare(cache);
      if (!auth) continue;

      if (networkRequestsMade > 0) {
        await this.delay(triangularDelayMs(this.random), signal);
        auth = await prepare(await this.cacheStore.readAsync(signal));
        if (!auth) continue;
      }

      networkRequestsMade += 1;
      try {
        await this.executeInFlight(accountKey, "manual", signal, auth, { ttlMs });
        results.push({ status: "live" });
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw error;
        if (error instanceof RefreshSkipped) {
          networkRequestsMade -= 1;
          const entry = error.cache.accounts[target.accountKey];
          const at = this.now();
          const fresh = !isEntryStale(entry, ttlMs, at);
          if (isActiveBackoff(error.cache, at) || hasPendingRequest(error.cache, at)) {
            circuitBrokenReason = error.message;
          }
          results.push({ status: fresh ? "cached" : "skipped", message: error.message });
          continue;
        }
        if (error instanceof CodexHttpError && error.kind === "rate_limit") {
          const latest = await this.cacheStore.readAsync().catch(() => cache);
          const backoff = isActiveBackoff(latest, this.now());
          circuitBrokenReason = backoff
            ? formatBackoffShort(backoff, this.now())
            : "Stopped after rate limit (429/403).";
        }
        results.push({ status: "error", message: errorMessage(error) });
      }
    }

    return results;
  }

  /** Only the last waiter may cancel a shared fetch. */
  executeInFlight(
    accountKey: string,
    kind: "manual" | "passive",
    callerSignal: AbortSignal,
    auth: CodexRequestAuth,
    policy: { bypassCooldown?: boolean; ttlMs?: number } = {},
  ): Promise<UsageReport> {
    if (callerSignal.aborted) return Promise.reject(abortError(callerSignal));

    const inFlightKey = `${accountKey}:${auth.fingerprint}`;
    let entry = this.inFlight.get(inFlightKey);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = (async () => {
        let requestId: string | undefined;
        try {
          requestId = await this.cacheStore.reserveRequest({
            accountKey,
            kind,
            now: this.now,
            random: this.random,
            timeoutMs: this.timeoutMs,
            signal: controller.signal,
            ...policy,
          });
          const report = await fetchCodexUsage(auth, controller.signal, this.timeoutMs, this.fetchFn, this.now());
          await this.cacheStore.recordSuccess({ accountKey, report, fetchedAt: this.now(), requestId, signal: controller.signal });
          return report;
        } catch (error) {
          if (requestId) {
            await this.cacheStore
              .recordFailure({
                requestId,
                error,
                now: this.now(),
                random: this.random,
              })
              .catch(() => undefined);
          }
          throw error;
        } finally {
          if (this.inFlight.get(inFlightKey)?.controller === controller) {
            this.inFlight.delete(inFlightKey);
          }
        }
      })();
      entry = { controller, promise, waiters: 0 };
      this.inFlight.set(inFlightKey, entry);
    }

    const shared = entry;
    shared.waiters++;
    return raceWithSignal(shared.promise, callerSignal, () => {
      // Cancel synchronously, before another dispatch can join an abandoned request.
      const error = abortError(callerSignal);
      if (--shared.waiters === 0) shared.controller.abort(error);
      return error;
    });
  }
}
