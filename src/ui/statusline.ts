import { projectQuota, selectCodexGroup, type AccountQuota, type UsageModelLike } from "../quota/windows.ts";
import { terminalText } from "../shared/values.ts";
import { formatCapacity, formatQuotaWindow, nextWindowPaint, quotaLabel, windowLabel } from "./format.ts";

type StatusInput = {
  model?: UsageModelLike;
  accountLabel: string;
  authError?: boolean;
  quota?: AccountQuota;
};

/** Text and the next redraw deadline use the same local projection. Never schedules a refresh. */
export function statusline(input: StatusInput, now: number): { text?: string; next?: number } {
  if (input.model?.provider !== "openai-codex") return {};
  const name = terminalText(input.accountLabel);
  if (input.authError) return { text: `${name} [auth error]` };
  const windows = projectQuota(input.quota, now);
  const group = selectCodexGroup(windows, input.model);
  const parts: string[] = [];
  let next = Infinity;
  for (const w of windows) {
    if (w.groupId !== group) continue;
    next = Math.min(next, nextWindowPaint(w, now));
    const value = formatQuotaWindow(w, now);
    if (!value) continue;
    const label = parts.length ? windowLabel(w) : quotaLabel(w);
    parts.push(`${label} ${value.percent}${value.countdown ? ` (${value.countdown})` : ""}`);
  }
  if (group === "codex") {
    const { effective } = formatCapacity(input.quota, windows, now);
    if (effective?.weeklyLimited) parts.push(`E${effective.percent}`);
  }
  return { text: [name, ...parts].join(" · "), next: Number.isFinite(next) ? next : undefined };
}
