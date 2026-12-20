import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SessionOccupancy } from "../sessions/occupancy.ts";
import { codexResetCount } from "../quota/reset.ts";
import { errorMessage } from "../quota/client.ts";
import { baseWindows, projectQuota, type ProjectedWindow } from "../quota/windows.ts";
import { type CodexUsageCacheData, emptyCacheData, type UsageCacheStore } from "../quota/store.ts";
import { terminalText } from "../shared/values.ts";
import { formatCapacity, formatCodexUsageDetail, formatQuotaWindow, nextWindowPaint, quotaLabel, usageFacts } from "./format.ts";

// No credentials or scheduling decisions enter the view.
export type PanelAccount = { name: string; key: string; active: boolean; sessions?: number; expired: boolean; issue?: string };
type Choice = { action: "switch" | "refresh" | "all" | "add" | "reset" | "remove"; name: string };
type Option = [Choice["action"], string];
type AccountOption = { action: Choice["action"]; label: string; key: "enter" | "r" | "u" | "d"; hint: string };
export type PanelOptions = {
  accounts: PanelAccount[];
  occupancy: SessionOccupancy;
  pinned: boolean;
  canReset: boolean;
  cacheUnavailable?: boolean;
  selected?: string;
  notice?: string;
  signal: AbortSignal;
  cacheStore: UsageCacheStore;
  now(): number;
  refresh(name: string | undefined, signal: AbortSignal, progress: (name: string) => void): Promise<string>;
};

export function panelAccounts(
  names: string[], active: string | undefined, counts: ReadonlyMap<string, number> | undefined,
  expired: Set<string>, keyFor: (name: string) => string,
): PanelAccount[] {
  return names.toSorted().map((name) => {
    const key = keyFor(name);
    return { name, key, active: name === active, sessions: counts ? counts.get(key) ?? 0 : undefined, expired: expired.has(name) };
  });
}

function commands(opts: PanelOptions): Option[] {
  const items: Option[] = [["add", "Add account"]];
  if (!opts.cacheUnavailable && opts.accounts.length > 1) items.push(["all", "Refresh all"]);
  return items;
}

function actions(row: PanelAccount, opts: PanelOptions, cache: CodexUsageCacheData): AccountOption[] {
  const items: AccountOption[] = [];
  if (!row.active && !opts.pinned) {
    items.push({ action: "switch", label: "Switch account", key: "enter", hint: "Enter Switch" });
  }
  if (!opts.cacheUnavailable) {
    if (row.active || !row.expired) items.push({ action: "refresh", label: "Refresh usage", key: "r", hint: "R Refresh" });
    const quota = cache.accounts[row.key];
    if (row.active && opts.canReset && quota && codexResetCount(quota)) {
      items.push({ action: "reset", label: "Redeem reset credit", key: "u", hint: "U Use reset" });
    }
  }
  if (!(row.active && opts.pinned)) items.push({ action: "remove", label: "Remove account", key: "d", hint: "D Remove" });
  return items;
}

function percentCell(value: { remaining: number; percent: string } | undefined, theme?: Theme) {
  if (!value) return theme ? theme.fg("dim", "—") : "—";
  return value.remaining > 20 || !theme ? value.percent : theme.fg(value.remaining ? "warning" : "error", value.percent);
}

function quotaCell(w: ProjectedWindow | undefined, now: number, theme?: Theme) {
  const value = formatQuotaWindow(w, now);
  const text = percentCell(value, theme);
  return value?.countdown ? `${text} (${value.countdown})` : text;
}

function summary(row: PanelAccount, cache: CodexUsageCacheData, now: number, theme?: Theme) {
  const entry = cache.accounts[row.key];
  const windows = projectQuota(entry, now);
  const { effective } = formatCapacity(entry, windows, now);
  return [...baseWindows(windows).map((w) => quotaCell(w, now, theme)), percentCell(effective, theme)];
}

// Keep each shortcut or value next to its label.
function pack(fields: string[], separator: string, width: number): string[] {
  const lines: string[] = [];
  for (const field of fields) {
    const last = lines.at(-1);
    if (last && visibleWidth(last + separator + field) <= width) lines[lines.length - 1] += separator + field;
    else lines.push(field);
  }
  return lines;
}

// RPC has no custom components or row shortcuts. Keep its native action selector.
async function pickRpc(ctx: ExtensionCommandContext, opts: PanelOptions, cache: CodexUsageCacheData): Promise<Choice | undefined> {
  const { accounts, signal } = opts;
  const title = [opts.pinned ? "Codex · PI_ACCOUNT" : "Codex", opts.notice, opts.cacheUnavailable && "Quota cache unavailable"].filter(Boolean).join("\n");
  const extra = commands(opts);
  while (!signal.aborted) {
    const now = opts.now();
    const labels = accounts.map((row) => {
      const [primary, weekly, effective] = summary(row, cache, now);
      return `${row.active ? "● " : ""}${row.name} · 5h ${primary} · 7d ${weekly} · E${effective} · Sessions: ${row.sessions ?? "?"}`;
    });
    const picked = await ctx.ui.select(title, [...labels, ...extra.map(([, label]) => label)], { signal });
    if (!picked || signal.aborted) return;
    const command = extra.find(([, label]) => label === picked);
    if (command) return { action: command[0], name: "" };
    const row = accounts[labels.indexOf(picked)];
    if (!row) return;
    const items = actions(row, opts, cache);
    const description = formatCodexUsageDetail(row.name, cache.accounts[row.key], opts.now()).join("\n");
    if (!items.length) { ctx.ui.notify(description, "info"); continue; }
    const selected = await ctx.ui.select(description, items.map((item) => item.label), { signal });
    const choice = items.find((item) => item.label === selected);
    if (choice && !signal.aborted) return { action: choice.action, name: row.name };
  }
}

export async function pickCodexAction(ctx: ExtensionCommandContext, opts: PanelOptions): Promise<Choice | undefined> {
  const { accounts, signal, cacheStore } = opts;
  let cache = await cacheStore.readForStatus(signal).catch(() => {
    opts = { ...opts, cacheUnavailable: true };
    return emptyCacheData();
  });
  if (signal.aborted) return;
  if (ctx.mode !== "tui") return pickRpc(ctx, opts, cache);
  return ctx.ui.custom<Choice | undefined>((tui, theme, keys, done) => {
    let index = Math.max(0, accounts.findIndex((a) => opts.selected ? a.name === opts.selected : a.active));
    let detailPage = 0;
    let notice = opts.notice;
    let task: AbortController | undefined;
    let syncing: string | undefined;
    let disposed = false;
    let revision = 0;
    const repaint = () => { if (!disposed) tui.requestRender(); };
    const reload = async () => {
      const seq = ++revision;
      try {
        const latest = await cacheStore.readForStatus(signal);
        if (seq !== revision || disposed) return;
        cache = latest;
        opts.cacheUnavailable = false;
      } catch {
        if (seq !== revision || disposed) return;
        opts.cacheUnavailable = true;
        cache = emptyCacheData();
        index = Math.min(index, accounts.length);
      }
      repaint();
    };
    const unwatch = cacheStore.watchWrites(() => void reload());
    const stopOccupancy = opts.occupancy.watch(() => {
      if (disposed) return;
      const counts = opts.occupancy.counts();
      for (const row of accounts) row.sessions = counts ? counts.get(row.key) ?? 0 : undefined;
      repaint();
    });
    let clock: ReturnType<typeof setTimeout> | undefined;
    const scheduleClock = (rows: PanelAccount[], now: number) => {
      clearTimeout(clock);
      let next = Infinity;
      for (const row of rows) {
        const windows = projectQuota(cache.accounts[row.key], now);
        for (const w of row === accounts[index] ? windows : baseWindows(windows)) {
          next = Math.min(next, nextWindowPaint(w, now));
        }
      }
      if (!disposed && Number.isFinite(next)) {
        clock = setTimeout(repaint, Math.min(2_147_483_647, Math.max(1, next - now)));
        clock.unref();
      }
    };
    const close = () => done(undefined);
    signal.addEventListener("abort", close, { once: true });
    const refresh = async (name?: string) => {
      const controller = new AbortController();
      task = controller;
      syncing = name;
      notice = undefined;
      repaint();
      try {
        notice = await opts.refresh(name, AbortSignal.any([signal, controller.signal]), (key) => { syncing = key; repaint(); });
      } catch (error) {
        notice = controller.signal.aborted ? "Cancelled" : errorMessage(error);
      } finally {
        task = undefined;
        syncing = undefined;
        if (!disposed) await reload();
      }
    };
    const accent = (s: string) => theme.fg("accent", s);
    const dim = (s: string) => theme.fg("dim", s);
    const option = (s: string, selected: boolean) => selected ? accent(`❯ ${s}`) : `  ${s}`;
    const preview = (row: PanelAccount, width: number, nameWidth: number, showSessions: boolean, showEffective: boolean, now: number) => {
      const entry = cache.accounts[row.key];
      const windows = projectQuota(entry, now);
      const { ratio, effective } = formatCapacity(entry, windows, now);
      const fields = opts.cacheUnavailable ? [] : usageFacts(entry, "inline");
      if (ratio) fields.splice(entry?.notes?.length ?? 0, 0, `K${ratio}`);
      if (!showEffective) fields.unshift(`E${percentCell(effective, theme)}`);
      if (!showSessions) fields.unshift(dim(`Sessions: ${row.sessions ?? "?"}`));
      const displayed = baseWindows(windows);
      const other = windows.filter((w) => !displayed.includes(w));
      if (fields.length || other.length || visibleWidth(row.name) > nameWidth) fields.unshift(accent(row.name));
      const lines = pack(fields, " · ", width);
      for (const w of other) lines.push(`${quotaLabel(w)} ${quotaCell(w, now, theme)}`);
      return lines.flatMap((line) => wrapTextWithAnsi(line, width));
    };
    return {
      invalidate() {},
      dispose() {
        disposed = true;
        clearTimeout(clock);
        unwatch?.();
        stopOccupancy?.();
        signal.removeEventListener("abort", close);
        task?.abort();
      },
      handleInput(data: string) {
        if (disposed || signal.aborted) return;
        const move = keys.matches(data, "tui.select.up") ? -1 : keys.matches(data, "tui.select.down") ? 1 : 0;
        const enter = keys.matches(data, "tui.select.confirm");
        const row = accounts[index];
        if (keys.matches(data, "tui.select.cancel")) {
          if (task) task.abort();
          else close();
        } else if (move) {
          const count = accounts.length + commands(opts).length;
          index = (index + move + count) % count;
          detailPage = 0;
          notice = undefined;
        } else if (keys.matches(data, "tui.select.pageUp")) detailPage = Math.max(0, detailPage - 1);
        else if (keys.matches(data, "tui.select.pageDown")) detailPage++;
        else {
          if (task) return;
          const matches = ({ key }: AccountOption) => {
            if (enter) return key === "enter";
            return key !== "enter" && (matchesKey(data, key) || matchesKey(data, `shift+${key}`));
          };
          const action = row ? actions(row, opts, cache).find(matches)?.action : enter && commands(opts)[index - accounts.length][0];
          if (!action) return;
          if (action === "refresh" || action === "all") void refresh(row?.name);
          else done({ action, name: row?.name ?? "" });
        }
        repaint();
      },
      render(width: number) {
        if (width <= 0) return [];
        const height = Math.max(6, (tui.terminal.rows || 24) - 4);
        const now = opts.now();
        const row = accounts[index];
        const stacked = width < 43;
        const showEffective = stacked || width >= 51;
        const showSessions = width >= 61;
        const nameWidth = stacked ? Math.max(1, width - 4) : Math.min(26, width - 35 - (showEffective ? 8 : 0) - (showSessions ? 10 : 0));
        const extra = commands(opts);
        const hints = row ? actions(row, opts, cache).map((item) => item.hint) : ["Enter Select"];
        const footer = pack(task ? [`Syncing ${syncing ?? "accounts"}`, "Esc Cancel"] : [...hints, "Esc Close"], "   ", width).map(dim);
        const warnings = [
          row?.issue, row?.expired && !row.active && (opts.pinned ? "Token expired" : "Token expired · switch to renew"),
          opts.cacheUnavailable && "Quota cache unavailable", notice,
        ].flatMap((s) => s ? [theme.fg("warning", terminalText(s))] : []);
        let details = row ? preview(row, width, nameWidth, showSessions, showEffective, now) : [];
        const rowHeight = stacked ? 4 : 1;
        const available = height - (stacked ? 1 : 2) - extra.length - warnings.length - footer.length;
        // Leave room for neighboring accounts even with many model-specific limits.
        const reserve = Math.min(3, accounts.length) * rowHeight;
        const pageSize = Math.max(1, available - reserve - 1);
        if (details.length > pageSize + 1) {
          const pages = Math.ceil(details.length / pageSize);
          detailPage = Math.min(detailPage, pages - 1);
          details = details.slice(detailPage * pageSize, (detailPage + 1) * pageSize);
          details.push(dim(`PgUp/PgDn ${detailPage + 1}/${pages}`));
        } else detailPage = 0;
        const count = Math.max(1, Math.min(10, Math.floor((available - details.length) / rowHeight)));
        const start = Math.max(0, Math.min(index - Math.floor(count / 2), accounts.length - count));
        const rows = accounts.slice(start, start + count);
        scheduleClock(rows, now);
        const page = row && rows.length < accounts.length ? `  ${index + 1}/${accounts.length}` : "";
        const lines = [accent("Codex") + dim((opts.pinned ? " · PI_ACCOUNT" : "") + page)];
        const columns = (name: string, primary: string, weekly: string, effective: string, sessions: string) =>
          truncateToWidth(name, nameWidth + 6, "", true) + truncateToWidth(primary, 14, "", true) +
          truncateToWidth(weekly, 15, "", true) + (showEffective ? truncateToWidth(effective, 8, "", true) : "") +
          (showSessions ? sessions.padStart(10) : "");
        if (!accounts.length) lines.push("No accounts configured.");
        else if (!stacked) lines.push(dim(columns("    Account", "5h", "7d", "E", "Sessions")));
        for (const item of rows) {
          const marker = item.active ? "●" : " ";
          const name = option(`${marker}${item.issue ? "!" : " "}${truncateToWidth(item.name, nameWidth)}`, item === row);
          const [primary, weekly, effective] = summary(item, cache, now, theme);
          if (stacked) lines.push(name, `    5h ${primary}`, `    7d ${weekly}`, `    E  ${effective}`);
          else lines.push(columns(name, primary, weekly, effective, String(item.sessions ?? "?")));
        }
        extra.forEach(([, label], i) => lines.push(option(label, index === accounts.length + i)));
        if (details.length && rows.length * rowHeight + details.length < available) lines.push("");
        return [...lines, ...details, ...warnings, ...footer].map((line) => truncateToWidth(line, width));
      },
    };
  }, { blocked: { kind: "question", message: "Codex accounts" } });
}
