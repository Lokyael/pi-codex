import { terminalText } from "../shared/values.ts";
import { projectQuota, type AccountQuota, type ProjectedWindow } from "../quota/windows.ts";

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

export function formatQuotaWindow(w: ProjectedWindow | undefined, now: number) {
  if (!w || w.remaining === null) return;
  return {
    remaining: w.remaining,
    percent: w.estimated ? "≈100%" : `${w.remaining.toFixed(0)}%`,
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
  for (const w of projectQuota(entry, now)) {
    const value = formatQuotaWindow(w, now);
    const label = `${quotaLabel(w)} limit:`;
    const reset = value?.countdown ? `   resets in ${value.countdown}` : "";
    lines.push(`${label.padEnd(16)}${value ? `${value.percent} left${reset}` : "—"}`);
  }
  return [...lines, ...usageFacts(entry, "full")];
}
