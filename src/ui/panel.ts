import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { SessionOccupancy } from "../sessions/occupancy.ts";
import { codexResetCount } from "../quota/reset.ts";
import { errorMessage, terminalText } from "../shared/values.ts";
import { baseWindows, projectQuota, type ProjectedWindow } from "../quota/windows.ts";
import { type CodexUsageCacheData, emptyCacheData, type UsageCacheStore } from "../quota/store.ts";
import { emptyProbeStoreData, type ProbeStore, type ProbeStoreData } from "../probes/store.ts";
import { formatCapacity, formatCodexUsageDetail, formatProbeInline, formatQuotaWindow, nextWindowPaint, quotaLabel, usageFacts } from "./format.ts";

// No credentials or scheduling decisions enter the view.
export type PanelAccount = { name: string; key: string; active: boolean; sessions?: number; expired: boolean; issue?: string; issueTone?: PanelNoticeTone };
type Choice = { action: "switch" | "refresh" | "all" | "add" | "reset" | "probe" | "remove"; name: string };
type Option = [Choice["action"], string];
type AccountOption = { action: Choice["action"]; label: string; key: "enter" | "r" | "u" | "p" | "d"; hint: string };
export type PanelNoticeTone = "info" | "warning" | "error";
export type PanelRefreshResult = string | { message: string; tone?: PanelNoticeTone };
export type PanelProbeOptions = {
  enabled?: boolean;
  store: ProbeStore;
  modelId?: string;
  effectiveEffort?: string;
  routeScorerVersion?: string;
  iqScorerVersion?: string;
  unavailable?: boolean;
  readRouteScorerVersion?: () => string;
  watchDubias?: (onChange: () => void) => (() => void) | undefined;
};
export type PanelOptions = {
  accounts: PanelAccount[];
  occupancy: SessionOccupancy;
  pinned: boolean;
  canReset: boolean;
  probe?: PanelProbeOptions;
  cacheUnavailable?: boolean;
  selected?: string;
  notice?: string;
  noticeTone?: PanelNoticeTone;
  signal: AbortSignal;
  cacheStore: UsageCacheStore;
  now(): number;
  refresh(name: string | undefined, signal: AbortSignal, progress: (name: string) => void): Promise<PanelRefreshResult>;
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
  const items: Option[] = [["add", "添加账户"]];
  if (!opts.cacheUnavailable && opts.accounts.length > 1) items.push(["all", "全部刷新"]);
  return items;
}

function actions(row: PanelAccount, opts: PanelOptions, cache: CodexUsageCacheData): AccountOption[] {
  const items: AccountOption[] = [];
  if (!row.active && !opts.pinned) {
    items.push({ action: "switch", label: "切换账户", key: "enter", hint: "Enter 切换" });
  }
  if (!opts.cacheUnavailable) {
    if (row.active || !row.expired) items.push({ action: "refresh", label: "刷新额度", key: "r", hint: "R 刷新" });
    const quota = cache.accounts[row.key];
    if (row.active && opts.canReset && quota && codexResetCount(quota)) {
      items.push({ action: "reset", label: "兑换重置", key: "u", hint: "U 重置" });
    }
  }
  if (row.active && opts.probe?.enabled) {
    items.push({ action: "probe", label: "模型探测", key: "p", hint: "P 探测" });
  }
  if (!(row.active && opts.pinned)) items.push({ action: "remove", label: "删除账户", key: "d", hint: "D 删除" });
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
async function pickRpc(
  ctx: ExtensionCommandContext,
  opts: PanelOptions,
  cache: CodexUsageCacheData,
  probes: ProbeStoreData | undefined,
  routeScorerVersion: string | undefined,
): Promise<Choice | undefined> {
  const { accounts, signal } = opts;
  const title = [opts.pinned ? "Codex · PI_ACCOUNT" : "Codex", opts.notice && terminalText(opts.notice), opts.cacheUnavailable && "额度缓存不可用", opts.probe?.unavailable && "探测历史不可用"].filter(Boolean).join("\n");
  const extra = commands(opts);
  while (!signal.aborted) {
    const now = opts.now();
    const labels = accounts.map((row) => {
      const [primary, weekly, effective] = summary(row, cache, now);
      return `${row.active ? "● " : ""}${terminalText(row.name)} · 5h ${primary} · 7d ${weekly} · E${effective} · 会话：${row.sessions ?? "?"}`;
    });
    const picked = await ctx.ui.select(title, [...labels, ...extra.map(([, label]) => label)], { signal });
    if (!picked || signal.aborted) return;
    const command = extra.find(([, label]) => label === picked);
    if (command) return { action: command[0], name: "" };
    const row = accounts[labels.indexOf(picked)];
    if (!row) return;
    const items = actions(row, opts, cache);
    const probeLines = formatProbeInline(probes, row.key, opts.probe?.modelId, opts.probe?.effectiveEffort, routeScorerVersion, opts.probe?.iqScorerVersion);
    const detail = formatCodexUsageDetail(row.name, cache.accounts[row.key], opts.now());
    const description = probeLines.length ? [...detail, "", ...probeLines.map((line) => `  ${line}`)].join("\n") : detail.join("\n");
    if (!items.length) { ctx.ui.notify(description, "info"); continue; }
    const selected = await ctx.ui.select(description, items.map((item) => item.label), { signal });
    const choice = items.find((item) => item.label === selected);
    if (choice && !signal.aborted) return { action: choice.action, name: row.name };
  }
}

export async function pickCodexAction(ctx: ExtensionCommandContext, opts: PanelOptions): Promise<Choice | undefined> {
  const { accounts, signal, cacheStore } = opts;
  let cacheUnavailable = opts.cacheUnavailable;
  let cache = await cacheStore.readForStatus(signal).catch(() => {
    cacheUnavailable = true;
    return emptyCacheData();
  });
  let probeUnavailable = opts.probe?.unavailable;
  let routeScorerVersion = opts.probe?.readRouteScorerVersion?.() ?? opts.probe?.routeScorerVersion;
  let probes: ProbeStoreData | undefined = opts.probe?.store
    ? await opts.probe.store.readForDisplay(signal).catch(() => {
        probeUnavailable = true;
        return undefined;
      })
    : emptyProbeStoreData();
  if (signal.aborted) return;
  const currentOpts = (): PanelOptions => ({
    ...opts,
    cacheUnavailable,
    probe: opts.probe ? { ...opts.probe, unavailable: probeUnavailable, routeScorerVersion } : undefined,
  });
  if (ctx.mode !== "tui") return pickRpc(ctx, currentOpts(), cache, probes, routeScorerVersion);
  return ctx.ui.custom<Choice | undefined>((tui, theme, keys, done) => {
    let index = Math.max(0, accounts.findIndex((a) => opts.selected ? a.name === opts.selected : a.active));
    let detailPage = 0;
    let notice = opts.notice;
    let noticeTone: PanelNoticeTone = opts.noticeTone ?? "warning";
    let task: AbortController | undefined;
    let syncing: string | undefined;
    let disposed = false;
    let cacheRevision = 0;
    let probeRevision = 0;
    const viewOpts = currentOpts;
    const repaint = () => { if (!disposed) tui.requestRender(); };
    const reloadCache = async () => {
      const seq = ++cacheRevision;
      try {
        const latest = await cacheStore.readForStatus(signal);
        if (seq !== cacheRevision || disposed) return;
        cache = latest;
        cacheUnavailable = false;
      } catch {
        if (seq !== cacheRevision || disposed) return;
        cacheUnavailable = true;
        cache = emptyCacheData();
        index = Math.min(index, accounts.length);
      }
      repaint();
    };
    const reloadProbes = async () => {
      if (!opts.probe?.store) return;
      const seq = ++probeRevision;
      if (opts.probe.readRouteScorerVersion) routeScorerVersion = opts.probe.readRouteScorerVersion();
      try {
        const latestProbes = await opts.probe.store.readForDisplay(signal);
        if (seq !== probeRevision || disposed) return;
        probes = latestProbes;
        probeUnavailable = false;
      } catch {
        if (seq !== probeRevision || disposed) return;
        probeUnavailable = true;
        probes = undefined;
      }
      repaint();
    };
    const unwatch = cacheStore.watchWrites(() => void reloadCache());
    const unwatchProbes = opts.probe?.store.watchWrites(() => void reloadProbes());
    const unwatchDubias = opts.probe?.watchDubias?.(() => {
      if (disposed || !opts.probe?.readRouteScorerVersion) return;
      routeScorerVersion = opts.probe.readRouteScorerVersion();
      repaint();
    });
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
      noticeTone = "warning";
      repaint();
      try {
        const outcome = await opts.refresh(name, AbortSignal.any([signal, controller.signal]), (key) => { syncing = key; repaint(); });
        if (typeof outcome === "string") {
          notice = outcome;
          noticeTone = "warning";
        } else {
          notice = outcome.message;
          noticeTone = outcome.tone ?? "warning";
        }
      } catch (error) {
        if (controller.signal.aborted) {
          notice = "已取消";
          noticeTone = "warning";
        } else {
          notice = errorMessage(error);
          noticeTone = "error";
        }
      } finally {
        task = undefined;
        syncing = undefined;
        if (!disposed) await reloadCache();
      }
    };
    const accent = (s: string) => theme.fg("accent", s);
    const dim = (s: string) => theme.fg("dim", s);
    const option = (s: string, selected: boolean) => selected ? accent(`❯ ${s}`) : `  ${s}`;
    const preview = (row: PanelAccount, width: number, nameWidth: number, showSessions: boolean, showEffective: boolean, now: number) => {
      const entry = cache.accounts[row.key];
      const windows = projectQuota(entry, now);
      const { ratio, effective } = formatCapacity(entry, windows, now);
      const fields = cacheUnavailable ? [] : usageFacts(entry, "inline");
      if (ratio) fields.splice(entry?.notes?.length ?? 0, 0, `K${ratio}`);
      const probeLines = formatProbeInline(probes, row.key, opts.probe?.modelId, opts.probe?.effectiveEffort, routeScorerVersion, opts.probe?.iqScorerVersion);
      if (!showEffective) fields.unshift(`E${percentCell(effective, theme)}`);
      if (!showSessions) fields.unshift(dim(`会话：${row.sessions ?? "?"}`));
      const displayed = baseWindows(windows);
      const other = windows.filter((w) => !displayed.includes(w));
      if (fields.length || probeLines.length || other.length || visibleWidth(row.name) > nameWidth) fields.unshift(accent(row.name));
      const lines = pack(fields, " · ", width);
      for (const w of other) lines.push(`${quotaLabel(w)} ${quotaCell(w, now, theme)}`);
      for (const probeLine of probeLines) {
        const sep = probeLine.indexOf("  ");
        lines.push(sep >= 0 ? `  ${dim(probeLine.slice(0, sep))}${probeLine.slice(sep)}` : `  ${probeLine}`);
      }
      return lines.flatMap((line) => wrapTextWithAnsi(line, width));
    };
    return {
      invalidate() {},
      dispose() {
        disposed = true;
        clearTimeout(clock);
        unwatch?.();
        unwatchProbes?.();
        unwatchDubias?.();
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
          const count = accounts.length + commands(viewOpts()).length;
          index = (index + move + count) % count;
          detailPage = 0;
          notice = undefined;
          noticeTone = "warning";
        } else if (keys.matches(data, "tui.select.pageUp")) detailPage = Math.max(0, detailPage - 1);
        else if (keys.matches(data, "tui.select.pageDown")) detailPage++;
        else {
          if (task) return;
          const matches = ({ key }: AccountOption) => {
            if (enter) return key === "enter";
            return key !== "enter" && (matchesKey(data, key) || matchesKey(data, `shift+${key}`));
          };
          const action = row ? actions(row, viewOpts(), cache).find(matches)?.action : enter && commands(viewOpts())[index - accounts.length][0];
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
        const extra = commands(viewOpts());
        const hints = row ? actions(row, viewOpts(), cache).map((item) => item.hint) : ["Enter 选择"];
        const footer = pack(task ? [`同步中 ${syncing ?? "账户"}`, "Esc 取消"] : [...hints, "Esc 关闭"], "   ", width).map(dim);
        const statusLines: string[] = [];
        if (row?.issue) {
          const tone = row.issueTone === "error" ? "error" : "warning";
          statusLines.push(...wrapTextWithAnsi(theme.fg(tone, terminalText(row.issue)), width));
        }
        statusLines.push(...[
          row?.expired && !row.active && (opts.pinned ? "令牌已过期" : "令牌已过期 · 切换以续期"),
          cacheUnavailable && "额度缓存不可用", probeUnavailable && "探测历史不可用",
        ].flatMap((s) => s ? wrapTextWithAnsi(theme.fg("warning", terminalText(s)), width) : []));
        if (notice) {
          const safeNotice = terminalText(notice);
          const styled = noticeTone === "error" ? theme.fg("error", safeNotice) : noticeTone === "info" ? safeNotice : theme.fg("warning", safeNotice);
          statusLines.push(...wrapTextWithAnsi(styled, width));
        }
        let details = row ? preview(row, width, nameWidth, showSessions, showEffective, now) : [];
        const rowHeight = stacked ? 4 : 1;
        const hasStatusGap = details.length > 0 && statusLines.length > 0;
        const available = height - (stacked ? 1 : 2) - extra.length - statusLines.length - footer.length - (hasStatusGap ? 1 : 0);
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
        const padLeftWidth = (s: string, target: number) => " ".repeat(Math.max(0, target - visibleWidth(s))) + s;
        const columns = (name: string, primary: string, weekly: string, effective: string, sessions: string) =>
          truncateToWidth(name, nameWidth + 6, "", true) + truncateToWidth(primary, 14, "", true) +
          truncateToWidth(weekly, 15, "", true) + (showEffective ? truncateToWidth(effective, 8, "", true) : "") +
          (showSessions ? padLeftWidth(sessions, 10) : "");
        if (!accounts.length) lines.push("未配置账户。");
        else if (!stacked) lines.push(dim(columns("    账户", "5h", "7d", "E", "会话")));
        for (const item of rows) {
          const marker = item.active ? "●" : " ";
          const name = option(`${marker}${item.issue ? "!" : " "}${truncateToWidth(item.name, nameWidth)}`, item === row);
          const [primary, weekly, effective] = summary(item, cache, now, theme);
          if (stacked) lines.push(name, `    5h ${primary}`, `    7d ${weekly}`, `    E  ${effective}`);
          else lines.push(columns(name, primary, weekly, effective, String(item.sessions ?? "?")));
        }
        extra.forEach(([, label], i) => lines.push(option(label, index === accounts.length + i)));
        if (details.length && rows.length * rowHeight + details.length < available) lines.push("");
        const gap = hasStatusGap ? [""] : [];
        return [...lines, ...details, ...gap, ...statusLines, ...footer].map((line) => truncateToWidth(line, width));
      },
    };
  }, { blocked: { kind: "question", message: "Codex 账户" } });
}
