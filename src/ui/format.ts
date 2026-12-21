import { terminalText } from "../shared/values.ts";
import { capacityView } from "../quota/capacity.ts";
import { projectQuota, type AccountQuota, type ProjectedWindow } from "../quota/windows.ts";
import { accountProbeBuckets, computeIqStats, computeRouteStats, type ProbeStoreData } from "../probes/store.ts";

// Countdown text rounds up, hiding minutes when both days and hours are present.
export function nextWindowPaint(w: ProjectedWindow | undefined, now: number): number {
  if (!w?.resetsAt || w.resetsAt <= now) return Infinity;
  if (w.remaining === null) return w.resetsAt;
  const minutes = Math.ceil((w.resetsAt - now) / 60_000);
  const shown = minutes >= 1_440 && minutes % 1_440 >= 60 ? Math.floor(minutes / 60) * 60 : minutes;
  return w.resetsAt - (shown - 1) * 60_000;
}

function countdown(ms: number): string {
  const total = Math.ceil(ms / 60_000);
  const days = Math.floor(total / 1440);
  const hours = Math.floor(total % 1440 / 60);
  const minutes = total % 60;
  if (days && hours) return `${days}d${hours}h`;
  return (days ? `${days}d` : hours ? `${hours}h` : "") + (minutes ? `${minutes}m` : "");
}

export function windowLabel(w: ProjectedWindow): string {
  const minutes = w.windowMinutes ?? (w.id.endsWith(":secondary") ? 10080 : 300);
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function percent(value: number, estimated: boolean): string {
  const text = value > 0 && value < 1 ? "<1" : value > 99 && value < 100 ? ">99" : value.toFixed(0);
  return `${estimated ? "≈" : ""}${text}%`;
}

export function formatCapacity(entry: AccountQuota | undefined, windows: ProjectedWindow[], now: number) {
  const { ratio, effective } = capacityView(entry, windows, now);
  return {
    ratio: ratio === undefined ? undefined : `≈${ratio.toFixed(1)}×`,
    effective: effective && { ...effective, percent: percent(effective.remaining, effective.estimated) },
  };
}

export function formatQuotaWindow(w: ProjectedWindow | undefined, now: number) {
  if (!w || w.remaining === null) return;
  return {
    remaining: w.remaining,
    percent: percent(w.remaining, w.estimated),
    countdown: w.resetsAt && w.resetsAt > now ? countdown(w.resetsAt - now) : undefined,
  };
}

export function usageFacts(entry: AccountQuota | undefined, layout: "inline" | "full"): string[] {
  const inline = layout === "inline";
  const facts = (entry?.notes ?? []).map(terminalText);
  for (const metric of entry?.metrics ?? []) {
    const value = terminalText(String(metric.value));
    if (metric.id === "reset-credits") facts.push(inline ? `Resets: ${value}` : `Usage limit resets: ${value} available`);
    if (metric.id === "credits") facts.push(`Credits: ${value}`);
  }
  if (!entry?.windows.length && !facts.length) facts.push(inline ? "No cached usage" : "No cached Codex usage data yet.");
  return facts;
}

export function quotaLabel(w: ProjectedWindow): string {
  return w.groupId === "codex" ? windowLabel(w) : `${terminalText(w.groupLabel)} ${windowLabel(w)}`;
}

export function formatCodexUsageDetail(name: string, entry: AccountQuota | undefined, now: number): string[] {
  const lines = [`Account: ${terminalText(name)}`, ""];
  const windows = projectQuota(entry, now);
  for (const w of windows) {
    const value = formatQuotaWindow(w, now);
    const label = `${quotaLabel(w)} limit:`;
    const reset = value?.countdown ? `   resets in ${value.countdown}` : "";
    lines.push(`${label.padEnd(16)}${value ? `${value.percent} left${reset}` : "—"}`);
  }
  const { ratio, effective } = formatCapacity(entry, windows, now);
  if (windows.some((w) => w.groupId === "codex")) lines.push(`E:              ${effective?.percent ?? "—"}`);
  if (ratio) lines.push(`K:              ${ratio}`);
  return [...lines, ...usageFacts(entry, "full")];
}

export function probeVersionTag(bucketVersion: string, activeVersion: string | undefined): string {
  if (activeVersion === undefined) return "";
  if (activeVersion === "") return " [no data]";
  return bucketVersion !== activeVersion ? " [old]" : "";
}

export function formatProbeInline(
  data: ProbeStoreData | undefined,
  accountKey: string,
  modelId: string | undefined,
  effectiveEffort: string | undefined,
  activeRouteScorerVersion?: string,
  activeIqScorerVersion?: string,
): string[] {
  if (!data || !modelId || !effectiveEffort) return [];
  const buckets = accountProbeBuckets(data, accountKey, { modelId, effectiveEffort });
  const parts: string[] = [];
  const routeBuckets = buckets.filter((b) => b.kind === "route");
  const route = (activeRouteScorerVersion ? routeBuckets.find((b) => b.scorerVersion === activeRouteScorerVersion) : undefined) ?? routeBuckets[0];
  if (route) {
    const stats = computeRouteStats(route);
    if (stats.last) {
      const hasPrediction = stats.last.status === "ok" && Boolean(stats.last.prediction);
      const decided = hasPrediction && (stats.last.verdict === "match" || stats.last.verdict === "mismatch");
      const prob = hasPrediction && stats.last.probability !== undefined && stats.last.probabilityStatus === "reference_calibrated"
        ? ` ${(stats.last.probability * 100).toFixed(0)}%`
        : "";
      const label = hasPrediction ? (stats.last.predictionName || stats.last.prediction!) : undefined;
      const ratio = decided && stats.validRuns > 0 ? ` (${stats.matchCount}/${stats.validRuns})` : "";
      const stale = probeVersionTag(route.scorerVersion, activeRouteScorerVersion);
      const head = label !== undefined ? `Route ${terminalText(stats.last.verdict)}: ${terminalText(label)}` : `Route ${terminalText(stats.last.verdict)}`;
      parts.push(`${head}${prob}${ratio}${stale}`);
    }
  }
  const iqBuckets = buckets.filter((b) => b.kind === "iq");
  const iq = (activeIqScorerVersion ? iqBuckets.find((b) => b.scorerVersion === activeIqScorerVersion) : undefined) ?? iqBuckets[0];
  if (iq) {
    const stats = computeIqStats(iq);
    if (stats.last) {
      const hasScore = stats.last.status === "ok" && stats.last.score !== null;
      const base = hasScore && stats.baselineScore !== undefined ? `/${stats.baselineScore}` : "";
      const drift = stats.last.drift.length ? " !" : "";
      const stale = probeVersionTag(iq.scorerVersion, activeIqScorerVersion);
      const verdictTag = stats.last.status === "ok" && stats.last.verdict !== "trustworthy" ? ` (${terminalText(stats.last.verdict)})` : "";
      const head = stats.last.status === "ok" ? (hasScore ? `${stats.last.score}` : "—") : terminalText(stats.last.verdict);
      parts.push(`IQ ${head}${base}${verdictTag}${drift}${stale}`);
    }
  }
  return parts;
}
