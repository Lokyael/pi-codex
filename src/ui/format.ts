import { visibleWidth } from "@earendil-works/pi-tui";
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

function padRightWidth(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

const VERDICT_LABELS: Record<string, string> = {
  match: "匹配",
  mismatch: "不匹配",
  inconclusive: "不确定",
  trustworthy: "可信",
  questionable: "存疑",
  untrustworthy: "不可信",
  stopped: "已停止",
  error: "错误",
};

export function probeVerdictLabel(verdict: string): string {
  const safe = terminalText(verdict);
  return VERDICT_LABELS[safe] ?? safe;
}

export function usageFacts(entry: AccountQuota | undefined, layout: "inline" | "full"): string[] {
  const inline = layout === "inline";
  const facts = (entry?.notes ?? []).map((note) => terminalText(note).replace(/^Plan:\s*/u, "套餐："));
  for (const metric of entry?.metrics ?? []) {
    const value = terminalText(String(metric.value));
    if (metric.id === "reset-credits") {
      if (inline && (metric.value === 0 || metric.value === "0")) continue;
      facts.push(inline ? `重置：${value}` : `可用重置：${value} 次`);
    }
    if (metric.id === "credits") {
      if (inline && (metric.value === "none" || metric.value === 0 || metric.value === "0")) continue;
      facts.push(`点数：${value}`);
    }
  }
  if (!entry?.windows.length && !facts.length) facts.push("暂无缓存额度");
  return facts;
}

export function quotaLabel(w: ProjectedWindow): string {
  return w.groupId === "codex" ? windowLabel(w) : `${terminalText(w.groupLabel)} ${windowLabel(w)}`;
}

export function formatCodexUsageDetail(name: string, entry: AccountQuota | undefined, now: number): string[] {
  const lines = [`账户：${terminalText(name)}`, ""];
  const windows = projectQuota(entry, now);
  for (const w of windows) {
    const value = formatQuotaWindow(w, now);
    const label = `${quotaLabel(w)} 限额：`;
    const reset = value?.countdown ? `   重置于 ${value.countdown}` : "";
    lines.push(`${padRightWidth(label, 14)}${value ? `剩余 ${value.percent}${reset}` : "—"}`);
  }
  const { ratio, effective } = formatCapacity(entry, windows, now);
  if (windows.some((w) => w.groupId === "codex")) lines.push(`${padRightWidth("E：", 14)}${effective?.percent ?? "—"}`);
  if (ratio) lines.push(`${padRightWidth("K：", 14)}${ratio}`);
  return [...lines, ...usageFacts(entry, "full")];
}

export function probeVersionTag(bucketVersion: string, activeVersion: string | undefined): string {
  if (activeVersion === undefined) return "";
  if (activeVersion === "") return " [无数据]";
  return bucketVersion !== activeVersion ? " [旧版]" : "";
}

function percentInt(value: number | null | undefined): string | undefined {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value * 100)}%` : undefined;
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
  const lines: string[] = [];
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
      const showLabel = label !== undefined && !(stats.last.verdict === "match" && stats.last.prediction === modelId);
      const ratio = decided && stats.validRuns > 0 ? ` (${stats.matchCount}/${stats.validRuns})` : "";
      const stale = probeVersionTag(route.scorerVersion, activeRouteScorerVersion);
      const tail = showLabel ? `${terminalText(label)}${prob}${ratio}` : `${prob.trim()}${ratio}`.trim();
      const detail = tail ? ` · ${tail}` : "";
      lines.push(`路由  ${probeVerdictLabel(stats.last.verdict)}${detail}${stale}`);
    }
  }
  const iqBuckets = buckets.filter((b) => b.kind === "iq");
  const iq = (activeIqScorerVersion ? iqBuckets.find((b) => b.scorerVersion === activeIqScorerVersion) : undefined) ?? iqBuckets[0];
  if (iq) {
    const stats = computeIqStats(iq);
    const last = stats.last;
    if (last) {
      const stale = probeVersionTag(iq.scorerVersion, activeIqScorerVersion);
      if (last.status !== "ok") {
        lines.push(`智力  ${probeVerdictLabel(last.verdict)}${stale}`);
      } else {
        const hasScore = last.score !== null;
        const base = hasScore && stats.baselineScore !== undefined && stats.baselineScore !== last.score
          ? ` (基线 ${stats.baselineScore})`
          : "";
        const segments = [hasScore ? `${last.score}${base}` : "—"];
        if (hasScore) {
          if (last.score! < 100) {
            const l1 = percentInt(last.l1);
            const l2 = percentInt(last.l2);
            const l3 = percentInt(last.l3);
            if (l1) segments.push(`L1 ${l1}`);
            if (l2) segments.push(`L2 ${l2}`);
            if (l3) segments.push(`L3 ${l3}`);
          }
          if (last.reasoningMedian !== null) segments.push(`推理 ${last.reasoningMedian}`);
        }
        if (last.verdict !== "trustworthy") segments.push(probeVerdictLabel(last.verdict));
        const drift = last.drift.length ? " !" : "";
        lines.push(`智力  ${segments.join(" · ")}${drift}${stale}`);
      }
    }
  }
  return lines;
}
