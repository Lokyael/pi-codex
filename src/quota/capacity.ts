import { isRecord } from "../shared/values.ts";
import { baseWindows, type AccountQuota, type ProjectedWindow, type QuotaWindow, type UsageReport } from "./windows.ts";

const MAX_CYCLES = 8;
const MAX_AGE = 30 * 86_400_000;
const MAX_ERROR = 0.15;

type Amounts = { primary: number; weekly: number };
type Anchor = Amounts & { reset: number; weekReset: number };
type Sample = Amounts & { reset: number; at: number };
export type Capacity = {
  updatedAt: number;
  plan?: string;
  anchor?: Anchor;
  samples: Sample[];
};

const time = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const percent = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 100;

/** Optional history is disposable, unlike the shared request budget. */
export function validCapacity(value: unknown): value is Capacity {
  if (!isRecord(value) || !time(value.updatedAt) || (value.plan !== undefined && typeof value.plan !== "string")) return false;
  const { anchor, samples, updatedAt } = value;
  if (anchor !== undefined && (!isRecord(anchor) || !percent(anchor.primary) || !percent(anchor.weekly) ||
      !time(anchor.reset) || !time(anchor.weekReset) || anchor.reset <= updatedAt || anchor.weekReset <= updatedAt)) return false;
  return Array.isArray(samples) && samples.length <= MAX_CYCLES && samples.every((s, i) =>
    isRecord(s) && percent(s.primary) && percent(s.weekly) && time(s.at) && s.at <= updatedAt &&
    time(s.reset) && s.reset > s.at && (!i || samples[i - 1].reset <= s.at));
}

/** Only pass windows from ONE report/event, never a merge of the latest values per id. */
export function observeCapacity(
  previous: AccountQuota | undefined, observation: QuotaWindow[] | UsageReport, now: number,
): Capacity | undefined {
  const history = previous?.capacity;
  const windows = Array.isArray(observation) ? observation : observation.windows;
  const at = Array.isArray(observation) ? windows[0]?.measuredAt : observation.capturedAt;
  // A GET may supersede plan metadata even when a newer model response owns the windows.
  const lastPlan = history?.plan ?? previous?.notes?.find((note) => note.startsWith("Plan: "));
  const plan = Array.isArray(observation) ? undefined : observation.notes?.find((note) => note.startsWith("Plan: "));
  const prior = plan && lastPlan && plan !== lastPlan ? undefined : history;
  if (!time(at) || at > now || at <= (history?.updatedAt ?? -1) || at <= (previous?.unmeasuredAt ?? -1) ||
      previous?.windows.some((w) => w.groupId === "codex" && w.measuredAt > at)) return prior;
  if (windows.some((w) => w.groupId === "codex" && w.windowMinutes !== undefined &&
      w.windowMinutes !== (w.id === "codex:primary" ? 300 : 10080))) return undefined;
  const [primary, weekly] = baseWindows(windows);
  const anchor = prior?.anchor;
  // Even an unpaired reading can prove a discontinuity. Compare with the last reading,
  // not just the anchor: a partial decrease may have preceded this increase.
  const interrupted = anchor && [primary, weekly].some((w) => {
    if (!w || w.measuredAt !== at) return false;
    const before = previous?.windows.find((old) => old.id === w.id);
    const deadline = w === primary ? anchor.reset : anchor.weekReset;
    return (time(w.resetsAt) && w.resetsAt > at && w.resetsAt !== deadline) ||
      (before && before.measuredAt < at && percent(before.remaining) && percent(w.remaining) && w.remaining > before.remaining);
  });
  const paired = primary?.measuredAt === at && weekly?.measuredAt === at;
  if (!paired && !interrupted) return prior;
  // A restart before the old 5h boundary is not another independent cycle.
  const continuing = anchor && !interrupted;
  const samples = (prior?.samples ?? []).filter((s) => at - s.at < MAX_AGE && (continuing || s.reset <= at));
  const next: Capacity = { updatedAt: at, samples };
  if (plan || lastPlan) next.plan = plan ?? lastPlan;
  const reset = primary?.resetsAt;
  const weekReset = weekly?.resetsAt;
  // Idle windows have no cycle identity. Never anchor on their placeholder reset times.
  if (!paired || primary.windowMinutes !== 300 || weekly.windowMinutes !== 10080 ||
      !time(reset) || !time(weekReset) || reset <= at || weekReset <= at ||
      !percent(primary.remaining) || !percent(weekly.remaining) || primary.remaining === 100 || weekly.remaining === 100) {
    return prior ? next : undefined;
  }
  const point = { primary: primary.remaining, weekly: weekly.remaining, reset, weekReset };
  if (!continuing) return { ...next, anchor: point };
  const delta = { primary: anchor.primary - point.primary, weekly: anchor.weekly - point.weekly };
  const active = samples.at(-1)?.reset === reset ? samples.pop() : undefined;
  if (delta.primary < (active?.primary ?? 0) || delta.weekly < (active?.weekly ?? 0)) {
    return { ...next, anchor: point }; // Quota increased: discard this interval.
  }
  // Replace, don't add, overlapping observations. Keep the anchor through sub-percent steps.
  if (delta.primary || delta.weekly) {
    const unchanged = active && delta.primary === active.primary && delta.weekly === active.weekly;
    samples.push({ ...delta, reset, at: unchanged ? active.at : at });
  }
  return { ...next, anchor, samples: samples.slice(-MAX_CYCLES) };
}

function estimate(history: Capacity | undefined, now: number) {
  if (!history || history.updatedAt > now) return;
  const samples = history.samples.filter((s) => now - s.at < MAX_AGE);
  const primary = samples.reduce((sum, s) => sum + s.primary, 0);
  const weekly = samples.reduce((sum, s) => sum + s.weekly, 0);
  if (samples.filter((s) => s.primary > 0 && s.weekly > 0).length < 3 || primary < 150 || weekly < 15) return;
  const ratio = primary / weekly;
  // Heuristic, not a confidence interval: allow a point of delta quantization per window,
  // but reject a material change in any cycle, even when a long history masks it.
  const noise = 1 + ratio;
  let error = Math.sqrt(samples.length) * noise / primary;
  for (const sample of samples) {
    const expected = sample.weekly * ratio;
    const residual = Math.abs(sample.primary - expected) - noise;
    if (residual > 0) error = Math.max(error, residual / Math.max(sample.primary, expected));
  }
  if (error > MAX_ERROR) return;
  return { ratio, error };
}

export type EffectiveQuota = { remaining: number; estimated: boolean; weeklyLimited: boolean };

/** Base 5h-equivalent allowance right now. Never used for account allocation or learning. */
export function capacityView(entry: AccountQuota | undefined, windows: ProjectedWindow[], now: number): {
  ratio?: number; effective?: EffectiveQuota;
} {
  const learned = estimate(entry?.capacity, now);
  const ratio = learned?.ratio;
  const [primary, weekly] = baseWindows(windows);
  const short = primary?.remaining;
  const week = weekly?.remaining;
  if (short === 0 || week === 0) {
    return { ratio, effective: { remaining: 0, estimated: false, weeklyLimited: week === 0 && short !== 0 } };
  }
  if (!learned || !primary || !weekly || short == null || week == null || primary.measuredAt !== weekly.measuredAt) return { ratio };
  const converted = week * learned.ratio;
  // Allow one point of uncertainty in the reported weekly percentage as well as K's error.
  const margin = learned.ratio * (1 + (week + 1) * learned.error);
  if (converted - margin > short + 1) {
    return { ratio, effective: { remaining: short, estimated: primary.estimated, weeklyLimited: false } };
  }
  if (converted + margin < short - 1 && converted > margin && margin <= Math.max(8, converted * 0.3)) {
    return { ratio, effective: { remaining: converted, estimated: true, weeklyLimited: true } };
  }
  return { ratio };
}
