import type { Capacity } from "./capacity.ts";

/** All times are milliseconds. Only observations, never projections, are saved. */
export type QuotaWindow = {
  id: string;
  groupId: string;
  groupLabel: string;
  windowMinutes?: number;
  measuredAt: number;
  resetsAt?: number;
  remaining: number | null;
};

type QuotaSnapshot = {
  windows: QuotaWindow[];
  metrics: { id: string; value: number | string }[];
  notes?: string[];
};

export type UsageReport = QuotaSnapshot & { capturedAt: number };

export type AccountQuota = QuotaSnapshot & {
  capacity?: Capacity;
  fetchedAt?: number; // Last successful GET, not a model response or a window reset.
  unmeasuredAt?: number; // Last consumed turn without a usable response snapshot.
};

export type ProjectedWindow = QuotaWindow & { estimated: boolean };

/** A GET can finish after a newer model response. Compare capture times per window, not arrival order. */
export function mergeWindows(previous: QuotaWindow[] = [], incoming: QuotaWindow[]): QuotaWindow[] {
  const windows = new Map(previous.map((w) => [w.id, w]));
  for (const w of incoming) {
    const prior = windows.get(w.id);
    if (!prior || prior.measuredAt <= w.measuredAt) windows.set(w.id, w);
  }
  return [...windows.values()];
}

export function mergeQuota(previous: AccountQuota | undefined, incoming: QuotaWindow[]): AccountQuota {
  return { metrics: [], ...previous, windows: mergeWindows(previous?.windows, incoming) };
}

export function lastObservation(entry: AccountQuota): number {
  return entry.windows.reduce((at, w) => Math.max(at, w.measuredAt), entry.fetchedAt ?? -Infinity);
}

export function projectQuota(entry: AccountQuota | undefined, now: number): ProjectedWindow[] {
  if (!entry) return [];
  return entry.windows.map((w) => {
    const { measuredAt, resetsAt } = w;
    const valid = w.remaining !== null && w.remaining >= 0 && w.remaining <= 100 &&
      Number.isSafeInteger(measuredAt) && measuredAt >= 0 && measuredAt <= now &&
      resetsAt !== undefined && Number.isSafeInteger(resetsAt) && resetsAt > measuredAt &&
      (entry.fetchedAt === undefined || entry.fetchedAt <= now) &&
      (w.windowMinutes === undefined || w.windowMinutes > 0);
    // Before first use, the reported reset time is a placeholder, not a running cycle.
    const idle = w.remaining === 100;
    const reset = valid && !idle && resetsAt <= now;
    // A reset can cover an unobserved turn only if it happened after that turn.
    const known = valid && (entry.unmeasuredAt === undefined || entry.unmeasuredAt < (reset ? resetsAt : measuredAt));
    return {
      ...w, resetsAt: idle ? undefined : resetsAt,
      estimated: known && reset, remaining: !known ? null : reset ? 100 : w.remaining,
    };
  });
}

export function baseWindows<T extends QuotaWindow>(windows: T[]) {
  const find = (minutes: number, fallback: string) => windows.find((w) => w.groupId === "codex" &&
    (w.windowMinutes === minutes || (w.windowMinutes === undefined && w.id === fallback)));
  return [find(300, "codex:primary"), find(10080, "codex:secondary")] as const;
}

export type UsageModelLike = {
  id: string;
  name?: string;
  provider: string;
};

export function selectCodexGroup(windows: QuotaWindow[], model?: UsageModelLike): string {
  const groups = new Map(windows.map((b) => [b.groupId, b.groupLabel]));
  const base = "codex";
  if (model?.provider !== "openai-codex") return base;
  const modelKeys = normalizedModelKeys(model);
  for (const [group, label] of groups) {
    if ([group, label].some((key) => modelKeys.has(normalizeKey(key)))) return group;
  }
  const variants = [...modelKeys]
    .map((key) => key.match(/(?:^|-)codex-(.+)$/)?.[1])
    .filter((value): value is string => Boolean(value));
  for (const variant of variants) {
    const matches = [...groups.keys()].filter((group) => {
      if (group === "codex") return false;
      const key = normalizeKey(group);
      return key ? normalizedKeyHasToken(key, variant) : false;
    });
    if (matches.length === 1) return matches[0];
  }
  return base;
}

function normalizedModelKeys(model: UsageModelLike): Set<string> {
  const keys = new Set<string>();
  for (const value of [model.id, model.name]) {
    const key = normalizeKey(value);
    if (!key) continue;
    keys.add(key);
    const index = key.indexOf("codex");
    if (index >= 0) keys.add(key.slice(index));
  }
  return keys;
}

function normalizeKey(value: string | undefined): string {
  return value?.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ?? "";
}

function normalizedKeyHasToken(key: string, token: string): boolean {
  return key === token || key.startsWith(`${token}-`) || key.endsWith(`-${token}`) || key.includes(`-${token}-`);
}
