import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { observeCapacity, validCapacity } from "./capacity.ts";
import { CodexHttpError } from "./client.ts";
import { type AccountQuota, lastObservation, mergeQuota, type QuotaWindow, type UsageReport } from "./windows.ts";
import { isRecord } from "../shared/values.ts";
import { type AccountStorageBackend, FileAccountStorageBackend, serializeStorage } from "../shared/storage.ts";

export const USAGE_CACHE_FILE = "pi-codex-quota.json";

export const ACTIVE_CACHE_TTL_MS = 10 * 60_000;
export const LONG_RUN_REFRESH_MS = 20 * 60_000;
export const INACTIVE_CACHE_TTL_MS = 15 * 60_000;
const PASSIVE_COOLDOWN_BASE_MS = 10 * 60_000;
const PASSIVE_COOLDOWN_JITTER_MS = 3 * 60_000;
const PASSIVE_DAILY_WINDOW_MS = 24 * 60 * 60_000;
export const PASSIVE_DAILY_LIMIT = 30;
export const MANUAL_COOLDOWN_MS = 60_000;

export const RATE_LIMIT_BACKOFF_STEPS_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000, 120 * 60_000] as const;
const RATE_LIMIT_BACKOFF_JITTER_MS = 5 * 60_000;
export const SERVER_ERROR_BACKOFF_STEPS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

const RATE_LIMIT_ESCALATION_WINDOW_MS = 4 * 60 * 60_000;
const SERVER_ERROR_ESCALATION_WINDOW_MS = 2 * 60 * 60_000;
export const REFRESH_BUSY = "Another local usage refresh is in progress.";

export type GlobalBackoffState = {
  until: number;
  level: number;
  kind: "rate_limit" | "server_error";
  updatedAt: number;
};

export type CodexUsageCacheData = {
  version: 1;
  accounts: Record<string, AccountQuota>;
  backoff?: GlobalBackoffState;
  passiveTimestamps: number[];
  nextPassiveNotBefore?: number;
  request?: { id: string; until: number };
  attempts?: Record<string, number>;
  // Key presence means positive Codex token usage since the last full snapshot.
  activity?: Record<string, { duringRequest?: string }>;
};

export class RefreshSkipped extends Error {
  readonly cache: CodexUsageCacheData;

  constructor(cache: CodexUsageCacheData, message: string) {
    super(message);
    this.cache = cache;
  }
}

function countPassiveAttempt(cache: CodexUsageCacheData, now: number, random: () => number): void {
  cache.passiveTimestamps = [...prunePassiveTimestamps(cache.passiveTimestamps, now), now];
  const jitter = Math.floor(clampUnit(random()) * PASSIVE_COOLDOWN_JITTER_MS);
  cache.nextPassiveNotBefore = Math.max(cache.nextPassiveNotBefore ?? 0, now + PASSIVE_COOLDOWN_BASE_MS + jitter);
}

export class UsageCacheStore {
  private readonly backend: AccountStorageBackend;

  constructor(backend: AccountStorageBackend = new FileAccountStorageBackend(
    join(getAgentDir(), USAGE_CACHE_FILE), join(getAgentDir(), "pi-codex-cache.json"),
  )) {
    this.backend = backend;
  }

  watchWrites(onWrite: () => void): (() => void) | undefined {
    try {
      return this.backend.watchWrites?.(onWrite);
    } catch {
      // A missing directory or unavailable watcher must not block startup. Pi events still repaint.
      return undefined;
    }
  }

  /** UI-only: atomic rename guarantees a complete old or new snapshot, even while a writer holds the lock. */
  async readForStatus(signal: AbortSignal): Promise<CodexUsageCacheData> {
    signal.throwIfAborted();
    if (this.backend instanceof FileAccountStorageBackend) return parseCacheData(this.backend.readSnapshot());
    return this.readAsync(signal);
  }

  async readAsync(signal?: AbortSignal): Promise<CodexUsageCacheData> {
    return serializeStorage(this.backend, () => this.backend.readAsync(async (raw) => parseCacheData(raw), signal), signal);
  }

  async updateAsync(
    mutator: (data: CodexUsageCacheData) => CodexUsageCacheData | undefined | Promise<CodexUsageCacheData>,
    signal?: AbortSignal,
  ): Promise<CodexUsageCacheData> {
    return serializeStorage(this.backend, () => this.backend.withLockAsync(async (raw) => {
      const current = parseCacheData(raw);
      const updated = await mutator(current);
      if (!updated) return { result: current };
      const next = normalizeCacheData(updated);
      return { result: next, next: `${JSON.stringify(next, null, 2)}\n` };
    }, signal), signal);
  }

  /** Only confirmed consumption publishes a model observation to other sessions. */
  recordConsumption(
    accountKey: string, quota?: QuotaWindow[], at = Date.now(), observation = quota, signal?: AbortSignal,
  ): Promise<CodexUsageCacheData> {
    return this.updateAsync((cache) => {
      const previous = cache.accounts[accountKey];
      if (quota?.length) {
        const next = mergeQuota(previous, quota);
        next.capacity = observeCapacity(previous, observation ?? [], at);
        // A later single-window update can invalidate the pair, but cannot supply a new sample.
        if (observation?.length === 2 && observation !== quota) {
          const later = quota.filter((w) => w.measuredAt > observation[0].measuredAt);
          if (later.length === 1) {
            const paired = { ...mergeQuota(previous, observation), capacity: next.capacity };
            next.capacity = observeCapacity(paired, later, at);
          }
        }
        cache.accounts[accountKey] = next;
      } else cache.accounts[accountKey] = {
        ...(previous ?? { windows: [], metrics: [] }), unmeasuredAt: Math.max(previous?.unmeasuredAt ?? 0, at),
      };
      cache.activity = { ...cache.activity, [accountKey]: { duringRequest: cache.request?.id } };
      return cache;
    }, signal);
  }

  interruptCapacity(accountKey: string, at: number): Promise<CodexUsageCacheData> {
    return this.updateAsync((cache) => {
      const history = cache.accounts[accountKey]?.capacity;
      if (!history || history.updatedAt > at) return;
      delete history.anchor;
      history.updatedAt = at;
      return cache;
    });
  }

  /** Recheck and reserve under the same short lock. Never hold the cache lock over HTTP. */
  async reserveRequest(params: {
    accountKey: string;
    kind: "manual" | "passive";
    now: () => number;
    random: () => number;
    timeoutMs: number;
    signal: AbortSignal;
    bypassCooldown?: boolean;
    ttlMs?: number;
  }): Promise<string> {
    const id = randomUUID();
    await this.updateAsync((cache) => {
      const now = params.now();
      const key = params.accountKey;
      const entry = cache.accounts[key];
      const backoff = isActiveBackoff(cache, now);
      if (backoff) throw new RefreshSkipped(cache, formatBackoffShort(backoff, now));
      if (hasPendingRequest(cache, now)) throw new RefreshSkipped(cache, REFRESH_BUSY);
      if (params.kind === "passive" && !canRunPassiveRefresh(cache, key, now, params.ttlMs)) {
        throw new RefreshSkipped(cache, "Passive refresh no longer needed.");
      }
      if (params.kind === "manual" && params.ttlMs !== undefined && !isEntryStale(entry, params.ttlMs, now)) {
        throw new RefreshSkipped(cache, "Cached usage is current.");
      }
      if (!params.bypassCooldown && getManualCooldownRemainingMs(entry, now, cache.attempts?.[key]) > 0) {
        throw new RefreshSkipped(cache, "Usage refresh is cooling down.");
      }
      // Charge at dispatch, including cancelled/failed requests. An abandoned lease expires after the HTTP deadline.
      cache.request = { id, until: now + params.timeoutMs + 5_000 };
      const recent = Object.entries(cache.attempts ?? {}).filter(([, at]) => now - at < MANUAL_COOLDOWN_MS);
      cache.attempts = { ...Object.fromEntries(recent), [key]: now };
      if (params.kind === "passive") countPassiveAttempt(cache, now, params.random);
      return cache;
    }, params.signal);
    return id;
  }

  async recordSuccess(params: {
    accountKey: string;
    report: UsageReport;
    fetchedAt: number;
    requestId?: string;
    signal?: AbortSignal;
  }): Promise<CodexUsageCacheData> {
    return this.updateAsync((current) => {
      if (params.requestId && current.request?.id !== params.requestId) return;
      const existing = current.accounts[params.accountKey];
      const { capturedAt, windows } = params.report;
      const next = mergeQuota(existing, capturedAt <= params.fetchedAt ? windows : windows.map((w) => ({ ...w, remaining: null })));
      if (params.fetchedAt >= (existing?.fetchedAt ?? -Infinity)) {
        next.capacity = observeCapacity(existing, params.report, params.fetchedAt);
        next.fetchedAt = params.fetchedAt;
        next.metrics = params.report.metrics;
        if (params.report.notes) next.notes = params.report.notes;
        else delete next.notes;
      }
      current.accounts[params.accountKey] = next;

      // Do not acknowledge consumption in a different Pi process while this GET was in flight.
      const concurrentUsage = params.requestId && current.activity?.[params.accountKey]?.duringRequest === params.requestId;
      if (current.activity && current.request?.id === params.requestId && !concurrentUsage) {
        delete current.activity[params.accountKey];
      }
      if (current.request?.id === params.requestId) delete current.request;

      // A concurrent success cannot clear active or newer backoff.
      const { backoff } = current;
      if (backoff && backoff.until <= params.fetchedAt && backoff.updatedAt < capturedAt) delete current.backoff;
      return current;
    }, params.signal);
  }

  async recordFailure(params: {
    error: unknown;
    requestId?: string;
    now: number;
    random?: () => number;
    signal?: AbortSignal;
  }): Promise<CodexUsageCacheData> {
    const rand = params.random ?? Math.random;
    return this.updateAsync((current) => {
      if (current.request?.id === params.requestId) delete current.request;
      const backoff = computeNextBackoff(current.backoff, params.error, params.now, rand);
      return { ...current, backoff };
    }, params.signal);
  }
}

function computeNextBackoff(
  current: GlobalBackoffState | undefined,
  error: unknown,
  now: number,
  random: () => number,
): GlobalBackoffState | undefined {
  if (!(error instanceof CodexHttpError) || error.kind === "client_error") {
    return current && current.until > now ? current : undefined;
  }
  const limited = error.kind === "rate_limit";
  if (!limited && current?.kind === "rate_limit" && current.until > now) return current;
  const kind = limited ? "rate_limit" : "server_error";
  const window = limited ? RATE_LIMIT_ESCALATION_WINDOW_MS : SERVER_ERROR_ESCALATION_WINDOW_MS;
  const level = current?.kind === kind && now - current.updatedAt < window ? current.level + 1 : 0;
  const steps = limited ? RATE_LIMIT_BACKOFF_STEPS_MS : SERVER_ERROR_BACKOFF_STEPS_MS;
  const step = steps[Math.min(level, steps.length - 1)];
  const delay = limited ? error.retryAfterMs ?? step + Math.floor(clampUnit(random()) * RATE_LIMIT_BACKOFF_JITTER_MS) : step;
  return { kind, level, until: Math.max(current?.until ?? 0, now + delay), updatedAt: now };
}

export function isActiveBackoff(cache: CodexUsageCacheData, now = Date.now()): GlobalBackoffState | undefined {
  return cache.backoff && cache.backoff.until > now ? cache.backoff : undefined;
}

export function isEntryStale(
  entry: AccountQuota | undefined,
  ttlMs: number,
  now = Date.now(),
): boolean {
  return !entry || now - lastObservation(entry) >= ttlMs;
}

export function getManualCooldownRemainingMs(
  entry: AccountQuota | undefined,
  now = Date.now(),
  attemptedAt?: number,
): number {
  if (!entry && attemptedAt === undefined) return 0;
  const lastAt = Math.max(entry?.fetchedAt ?? 0, attemptedAt ?? 0);
  const elapsed = now - lastAt;
  if (elapsed < 0) return 0;
  return Math.max(0, MANUAL_COOLDOWN_MS - elapsed);
}

export function hasPendingRequest(cache: CodexUsageCacheData, now: number): boolean {
  return cache.request !== undefined && cache.request.until > now;
}

export function canRunPassiveRefresh(
  cache: CodexUsageCacheData,
  accountKey: string,
  now = Date.now(),
  ttlMs = ACTIVE_CACHE_TTL_MS,
): boolean {
  if (isActiveBackoff(cache, now) || hasPendingRequest(cache, now)) return false;
  if (cache.nextPassiveNotBefore !== undefined && cache.nextPassiveNotBefore > now) return false;
  if (!cache.activity || !Object.hasOwn(cache.activity, accountKey)) return false;
  const entry = cache.accounts[accountKey];
  return isEntryStale(entry, ttlMs, now) && getManualCooldownRemainingMs(entry, now, cache.attempts?.[accountKey]) === 0 &&
    prunePassiveTimestamps(cache.passiveTimestamps, now).length < PASSIVE_DAILY_LIMIT;
}

export function formatBackoffShort(backoff: GlobalBackoffState, now = Date.now()): string {
  const remainingSec = Math.max(1, Math.ceil((backoff.until - now) / 1_000));
  const label = backoff.kind === "rate_limit" ? "Rate limited" : "Backoff";
  if (remainingSec >= 60) {
    const mins = Math.ceil(remainingSec / 60);
    return `${label} (${mins}m remaining)`;
  }
  return `${label} (${remainingSec}s remaining)`;
}

export function emptyCacheData(): CodexUsageCacheData {
  return {
    version: 1,
    accounts: Object.create(null),
    passiveTimestamps: [],
  };
}

function parseCacheData(raw: string | undefined): CodexUsageCacheData {
  if (raw === undefined) return emptyCacheData();
  try {
    return normalizeCacheData(JSON.parse(raw));
  } catch {
    // A broken cache must not silently reset the shared budget or backoff.
    throw new Error(`Cannot verify ${USAGE_CACHE_FILE}. Quota requests are disabled.`);
  }
}

// Reject malformed display fields before Pi's synchronous render path sees them.
function validQuota(entry: unknown): entry is AccountQuota {
  return isRecord(entry) && [entry.fetchedAt, entry.unmeasuredAt].every((n) => n === undefined || Number.isFinite(n)) &&
    (entry.notes === undefined || (Array.isArray(entry.notes) && entry.notes.every((item) => typeof item === "string"))) &&
    Array.isArray(entry.metrics) && entry.metrics.every((m) => isRecord(m) && typeof m.id === "string" &&
      (typeof m.value === "string" || Number.isFinite(m.value))) &&
    Array.isArray(entry.windows) && entry.windows.every((w) => isRecord(w) && typeof w.groupId === "string" &&
      (w.id === `${w.groupId}:primary` || w.id === `${w.groupId}:secondary`) && typeof w.groupLabel === "string" &&
      Number.isFinite(w.measuredAt) && (w.remaining === null || Number.isFinite(w.remaining)) &&
      [w.windowMinutes, w.resetsAt].every((n) => n === undefined || Number.isFinite(n))) &&
    new Set(entry.windows.map((w) => w.id)).size === entry.windows.length;
}

function normalizeCacheData(value: unknown): CodexUsageCacheData {
  const invalid = () => new Error("Invalid quota cache.");
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.accounts) ||
      !Array.isArray(value.passiveTimestamps) || !value.passiveTimestamps.every(finite)) throw invalid();
  const cache = emptyCacheData();
  cache.passiveTimestamps = value.passiveTimestamps;
  for (const [key, entry] of Object.entries(value.accounts)) {
    if (!validQuota(entry)) throw invalid();
    if (!validCapacity(entry.capacity)) delete entry.capacity;
    cache.accounts[key] = entry;
  }
  const { backoff, request, nextPassiveNotBefore, attempts, activity } = value;
  if (backoff !== undefined) {
    if (!isRecord(backoff)) throw invalid();
    const { until, level, kind, updatedAt } = backoff;
    if (!finite(until) || !finite(updatedAt) || !finite(level) || !Number.isSafeInteger(level) || level < 0 ||
        (kind !== "rate_limit" && kind !== "server_error")) throw invalid();
    cache.backoff = { until, level, kind, updatedAt };
  }
  if (request !== undefined) {
    if (!isRecord(request) || typeof request.id !== "string" || !request.id || !finite(request.until)) throw invalid();
    cache.request = { id: request.id, until: request.until };
  }
  if (nextPassiveNotBefore !== undefined) {
    if (!finite(nextPassiveNotBefore)) throw invalid();
    cache.nextPassiveNotBefore = nextPassiveNotBefore;
  }
  if (attempts !== undefined) {
    if (!isRecord(attempts) || !Object.values(attempts).every(finite)) throw invalid();
    cache.attempts = Object.assign(Object.create(null), attempts);
  }
  if (activity !== undefined) {
    if (!isRecord(activity)) throw invalid();
    const entries: NonNullable<CodexUsageCacheData["activity"]> = Object.create(null);
    for (const [key, item] of Object.entries(activity)) {
      if (!isRecord(item)) throw invalid();
      const { duringRequest } = item;
      if (Object.keys(item).some((field) => field !== "duringRequest") ||
          (duringRequest !== undefined && typeof duringRequest !== "string")) throw invalid();
      entries[key] = { duringRequest };
    }
    if (Object.keys(entries).length) cache.activity = entries;
  }
  return cache;
}

function prunePassiveTimestamps(timestamps: readonly number[], now: number): number[] {
  const cutoff = now - PASSIVE_DAILY_WINDOW_MS;
  return timestamps.filter((ts) => Number.isFinite(ts) && ts > cutoff && ts <= now + 60_000);
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(0.999999999, Math.max(0, value));
}
