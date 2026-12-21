import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runTask } from "@narumitw/pi-tui-kit";
import { CODEX_PROVIDER_ID } from "../accounts/oauth.ts";
import type { QuotaWindow } from "../quota/windows.ts";
import { isAbortError, raceWithSignal } from "../shared/async.ts";
import { errorMessage, terminalText } from "../shared/values.ts";
import {
  downloadDubiasData,
  DUBIAS_DATA_DIR_NAME,
  fetchDubiasManifest,
  PINNED_DUBIAS_DATA,
  readLocalDubiasData,
  readLocalDubiasMeta,
  UPDATE_DUBIAS_SOURCES,
} from "../probes/dubias-data.ts";
import { IQ_QUICK_TASK_COUNT } from "../probes/iq-core.ts";
import {
  DEFAULT_IQ_LEVEL,
  effectiveThinkingLevel,
  iqScorerVersion,
  loadLocalRouteScorer,
  type ProbeStreamCall,
  type ProbeThinkingLevel,
  ROUTE_CHALLENGE_COUNT,
  type RouteScorer,
  routeScorerVersion,
  runIqProbe,
  runRouteProbe,
  type VerifiedProbeTarget,
} from "../probes/runner.ts";
import {
  accountProbeBuckets,
  computeIqStats,
  computeRouteStats,
  type IqProbeRecord,
  PROBE_STORE_FILE,
  type ProbeStore,
  ProbeStoreCorruptError,
  type RouteProbeRecord,
} from "../probes/store.ts";
import { probeVerdictLabel, probeVersionTag } from "./format.ts";
import type { PanelNoticeTone } from "./panel.ts";

export type ProbeActionDependencies = {
  dubiasDir?: string;
  fetchFn?: typeof fetch;
  loadRouteScorer?: (dir?: string, options?: { signal?: AbortSignal; now?: () => number }) => Promise<RouteScorer>;
  streamModel?: ProbeStreamCall;
  timeoutMs?: number;
};

export type ProbeNotice = {
  message: string;
  tone: PanelNoticeTone;
};

type ProbeChoice = "route" | "iq" | "full" | "history" | "data";

const DRIFT_LABELS: Record<string, string> = {
  "iq-score": "分数下降",
  "iq-reasoning": "推理下降",
  "iq-verdict": "判定下降",
};

function formatPercent(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value * 100)}%` : "—";
}

function summarizeRoute(record: RouteProbeRecord, modelId: string): string {
  if (record.status === "stopped_403") return "路由 HTTP 403 停止";
  if (record.status === "stopped_429") return "路由 HTTP 429 停止";
  if (record.status !== "ok") return `路由探测失败（${terminalText(record.errorKind ?? "error")}）`;
  const prob = record.probability !== undefined && record.probabilityStatus === "reference_calibrated"
    ? ` (${(record.probability * 100).toFixed(1)}%)`
    : "";
  const top = terminalText(record.predictionName || record.prediction || "unknown");
  const rank = record.configuredRank !== undefined ? ` · ${terminalText(modelId)} #${record.configuredRank}` : "";
  const trunc = record.truncatedSamples ? ` · 截断 ${record.truncatedSamples}` : "";
  return `路由 [${probeVerdictLabel(record.verdict)}]：${top}${prob}${rank} · 有效 ${record.validSamples}/${record.totalSamples}${trunc}`;
}

function summarizeIq(record: IqProbeRecord, driftLabels: string[]): string {
  if (record.status === "stopped_403") return "智力 HTTP 403 停止";
  if (record.status === "stopped_429") return "智力 HTTP 429 停止";
  if (record.status !== "ok") return `智力探测失败（${terminalText(record.errorKind ?? "error")}）`;
  const parts = [
    `智力 [${probeVerdictLabel(record.verdict)}]：${record.score ?? "—"}/100`,
    `L2 ${formatPercent(record.l2)}`,
    `L3 ${formatPercent(record.l3)}`,
  ];
  if (record.errors) parts.push(`错误 ${record.errors}/${record.calls}`);
  if (record.reasoningMedian !== null) parts.push(`推理中位 ${record.reasoningMedian}`);
  if (driftLabels.length) parts.push(`漂移：${driftLabels.map((d) => terminalText(DRIFT_LABELS[d] ?? d)).join("、")}`);
  return parts.join(" · ");
}

export function formatHistoryLines(
  account: string,
  accountKey: string,
  modelId: string,
  effectiveEffort: string,
  data: Awaited<ReturnType<ProbeStore["readAsync"]>>,
  activeRouteScorerVersion?: string,
  activeIqScorerVersion?: string,
): string[] {
  const buckets = accountProbeBuckets(data, accountKey, { modelId, effectiveEffort });
  const header = `探测历史 · ${terminalText(account)} · ${terminalText(modelId)}（${terminalText(effectiveEffort)}）`;
  if (!buckets.length) return [header, "暂无探测记录。"];
  const lines = [header];
  for (const bucket of buckets) {
    if (bucket.kind === "route") {
      const s = computeRouteStats(bucket);
      const recent = s.recentTop1.length ? ` · 近期：${s.recentTop1.map(terminalText).join(", ")}` : "";
      const tag = probeVersionTag(bucket.scorerVersion, activeRouteScorerVersion);
      lines.push(`路由（${terminalText(bucket.scorerVersion)}）${tag}：${s.matchCount} 匹配 / ${s.mismatchCount} 不匹配 / ${s.inconclusiveCount} 不确定（共 ${s.totalRuns} 次）${recent}`);
      if (s.last) lines.push(`  最近：${summarizeRoute(s.last, bucket.modelId)}`);
    } else {
      const s = computeIqStats(bucket);
      const range = s.minScore !== undefined && s.maxScore !== undefined ? `最低 ${s.minScore} 均值 ${s.avgScore} 最高 ${s.maxScore}` : "无有效分";
      const base = s.baselineScore !== undefined ? `基线 ${s.baselineScore}` : "无基线";
      const tag = probeVersionTag(bucket.scorerVersion, activeIqScorerVersion);
      lines.push(`智力（${terminalText(bucket.scorerVersion)}）${tag}：${base} · ${range} · 漂移 ${s.driftCount}（共 ${s.totalRuns} 次）`);
      if (s.last) lines.push(`  最近：${summarizeIq(s.last, s.last.drift)}`);
    }
  }
  return lines;
}

export async function runProbeMenu(ctx: ExtensionCommandContext, options: {
  account: string;
  key: string;
  getThinkingLevel(): ProbeThinkingLevel;
  signal: AbortSignal;
  isCurrent(): boolean;
  syncAuth(signal: AbortSignal): Promise<void>;
  verifyBeforeRequest(signal: AbortSignal): Promise<VerifiedProbeTarget>;
  onConsumption(quota: QuotaWindow[] | undefined, pairedQuota: QuotaWindow[] | undefined): Promise<void>;
  probeStore: ProbeStore;
  now(): number;
  deps?: ProbeActionDependencies;
}): Promise<ProbeNotice | undefined> {
  if (ctx.model?.provider !== CODEX_PROVIDER_ID || !options.isCurrent()) return undefined;
  const modelId = ctx.model.id;
  const initialEffort = effectiveThinkingLevel(ctx.model, options.getThinkingLevel());
  const { probeStore, deps } = options;
  const localMeta = readLocalDubiasMeta(deps?.dubiasDir);
  const dataLabel = localMeta
    ? "更新或修复 Dubias 参考库"
    : "下载 Dubias 参考库（约 7.5 MB）";

  const labels: Array<[ProbeChoice, string]> = [
    ["route", `路由指纹（${ROUTE_CHALLENGE_COUNT} 次）`],
    ["iq", `智力检测 — ${DEFAULT_IQ_LEVEL}（${IQ_QUICK_TASK_COUNT} 次）`],
    ["full", `完整探测（${ROUTE_CHALLENGE_COUNT + IQ_QUICK_TASK_COUNT} 次）`],
    ["history", "探测历史"],
    ["data", dataLabel],
  ];
  const picked = await ctx.ui.select(
    `探测 · ${terminalText(options.account)} · ${terminalText(modelId)}（${terminalText(initialEffort)}）`,
    labels.map(([, label]) => label),
    { signal: options.signal },
  );
  if (!picked || options.signal.aborted) return undefined;
  if (!options.isCurrent()) return { message: "探测已取消：当前账户或模型已变更。", tone: "warning" };
  const choice = labels.find(([, label]) => label === picked)?.[0];
  if (!choice) return undefined;

  if (choice === "history") {
    try {
      const data = await probeStore.readAsync(options.signal);
      if (!options.isCurrent()) return undefined;
      const currentMeta = readLocalDubiasMeta(deps?.dubiasDir);
      const activeRouteVer = currentMeta ? routeScorerVersion(currentMeta.builtAt) : "";
      const activeIqVer = iqScorerVersion(DEFAULT_IQ_LEVEL);
      ctx.ui.notify(
        formatHistoryLines(options.account, options.key, modelId, initialEffort, data, activeRouteVer, activeIqVer).join("\n"),
        "info",
      );
      return undefined;
    } catch (error) {
      return options.signal.aborted && isAbortError(error) ? undefined : { message: errorMessage(error), tone: "error" };
    }
  }

  if (choice === "data") {
    const currentMeta = readLocalDubiasMeta(deps?.dubiasDir);
    const verifiedLocal = currentMeta ? readLocalDubiasData(deps?.dubiasDir) : undefined;
    const outcome = await handleDubiasDownload(ctx, {
      isCurrent: options.isCurrent,
      signal: options.signal,
      now: options.now,
      dubiasDir: deps?.dubiasDir,
      fetchFn: deps?.fetchFn,
      updating: !!verifiedLocal,
      repairing: !!currentMeta && !verifiedLocal,
      localSha256: verifiedLocal?.sha256,
    });
    return outcome.notice ? { message: outcome.notice, tone: outcome.tone ?? "info" } : undefined;
  }

  let downloadNotice: ProbeNotice | undefined;
  const toneRank = { info: 0, warning: 1, error: 2 };
  const mergeDownloadNotice = (next?: ProbeNotice): ProbeNotice | undefined => {
    if (!downloadNotice) return next;
    if (!next) return downloadNotice;
    return {
      message: `${downloadNotice.message} · ${next.message}`,
      tone: toneRank[next.tone] >= toneRank[downloadNotice.tone] ? next.tone : downloadNotice.tone,
    };
  };
  const needsRoute = choice === "route" || choice === "full";
  if (needsRoute && !deps?.loadRouteScorer && !readLocalDubiasData(deps?.dubiasDir)) {
    const currentMeta = readLocalDubiasMeta(deps?.dubiasDir);
    const outcome = await handleDubiasDownload(ctx, {
      isCurrent: options.isCurrent,
      signal: options.signal,
      now: options.now,
      dubiasDir: deps?.dubiasDir,
      fetchFn: deps?.fetchFn,
      updating: false,
      repairing: Boolean(currentMeta),
    });
    if (!outcome.ready) {
      return outcome.notice ? { message: outcome.notice, tone: outcome.tone ?? "warning" } : undefined;
    }
    if (outcome.notice) downloadNotice = { message: outcome.notice, tone: outcome.tone ?? "info" };
  }

  // Wait for idle before confirming so confirmation reflects the settled session state.
  try {
    await raceWithSignal(ctx.waitForIdle(), options.signal);
  } catch (error) {
    if (isAbortError(error)) {
      return options.isCurrent()
        ? downloadNotice
        : mergeDownloadNotice({ message: "探测已取消：当前账户、模型或推理档位已变更。", tone: "warning" });
    }
    throw error;
  }
  if (options.signal.aborted) return downloadNotice;
  if (!options.isCurrent() || ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== modelId) {
    return mergeDownloadNotice({ message: "探测已取消：当前账户或模型已变更。", tone: "warning" });
  }

  let storeCorrupt = false;
  let storeWarning = "";
  try {
    await probeStore.readAsync(options.signal);
  } catch (error) {
    if (options.signal.aborted && isAbortError(error)) return downloadNotice;
    storeCorrupt = error instanceof ProbeStoreCorruptError;
    storeWarning = storeCorrupt
      ? `警告：${PROBE_STORE_FILE} 已损坏，结果可能无法保存。`
      : `警告：无法读取 ${PROBE_STORE_FILE}（${terminalText(errorMessage(error))}），结果可能无法保存。`;
  }
  if (options.signal.aborted) return downloadNotice;
  if (!options.isCurrent() || ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== modelId) {
    return mergeDownloadNotice({ message: "探测已取消：当前账户或模型已变更。", tone: "warning" });
  }

  const liveThinking = options.getThinkingLevel();
  const effectiveEffort = effectiveThinkingLevel(ctx.model, liveThinking);
  const count = choice === "route" ? ROUTE_CHALLENGE_COUNT : choice === "iq" ? IQ_QUICK_TASK_COUNT : ROUTE_CHALLENGE_COUNT + IQ_QUICK_TASK_COUNT;
  const choiceLabel = choice === "route" ? "路由" : choice === "iq" ? "智力" : "完整";
  const confirmed = await ctx.ui.confirm(
    `运行${choiceLabel}探测？`,
    [
      `账户：${terminalText(options.account)}`,
      `模型：${terminalText(modelId)}（档位：${terminalText(effectiveEffort)}）`,
      `请求：${count} 次（消耗额度，不写历史）`,
      storeWarning,
      needsRoute ? "路由结果仅供参考（闭集排名）。" : "",
    ].filter(Boolean).join("\n"),
    { signal: options.signal },
  );
  if (!confirmed || options.signal.aborted) return downloadNotice;
  if (!ctx.isIdle()) {
    return mergeDownloadNotice({ message: "探测已取消：会话正忙。", tone: "warning" });
  }
  if (!options.isCurrent() || ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== modelId ||
      effectiveThinkingLevel(ctx.model, options.getThinkingLevel()) !== effectiveEffort) {
    return mergeDownloadNotice({ message: "探测已取消：当前账户、模型或推理档位已变更。", tone: "warning" });
  }

  const streamModel: ProbeStreamCall = deps?.streamModel ?? ((target, context, callOpts) =>
    ctx.modelRegistry.streamSimple(target, context, callOpts).result());
  const loadScorer = deps?.loadRouteScorer ?? loadLocalRouteScorer;

  const summaryLines: string[] = [];
  const state: {
    tone: PanelNoticeTone;
    routeSaved: boolean;
    iqSaved: boolean;
    iqCancelledAfterRouteSave: boolean;
  } = { tone: "info", routeSaved: false, iqSaved: false, iqCancelledAfterRouteSave: false };
  const escalate = (next: PanelNoticeTone) => {
    if (toneRank[next] > toneRank[state.tone]) state.tone = next;
  };
  const taskResult = await runTask(ctx, {
    label: `正在探测 ${terminalText(modelId)}（${choiceLabel}）…`,
    signal: options.signal,
    isCurrent: options.isCurrent,
    cancellable: true,
    onError: () => {},
    task: async ({ signal }) => {
      await options.syncAuth(signal);
      signal.throwIfAborted();
      let stoppedEarly = false;

      if (choice === "route" || choice === "full") {
        // Fail fast before loading/hashing the local Dubias detector.
        await options.verifyBeforeRequest(signal);
        const scorer = await loadScorer(deps?.dubiasDir, { signal, now: options.now });
        signal.throwIfAborted();
        const route = await runRouteProbe({
          modelId,
          signal,
          verifyBeforeRequest: options.verifyBeforeRequest,
          streamModel,
          onConsumption: options.onConsumption,
          timeoutMs: deps?.timeoutMs,
          now: options.now,
          scorer,
        });
        if (route.record.status === "cancelled" || !options.isCurrent()) return undefined;
        try {
          await probeStore.appendRecord({
            accountKey: options.key,
            modelId,
            effectiveEffort,
            kind: "route",
            scorerVersion: route.scorerVersion,
          }, route.record, signal);
          state.routeSaved = true;
        } catch (error) {
          if (signal.aborted && isAbortError(error)) return undefined;
          escalate("warning");
          summaryLines.push("警告：路由记录未保存。");
        }
        summaryLines.push(summarizeRoute(route.record, modelId));
        if (route.record.status === "stopped_403" || route.record.status === "stopped_429" || route.record.verdict === "mismatch") {
          escalate("warning");
        } else if (route.record.status === "error") {
          escalate("error");
        }
        if (route.record.status !== "ok") stoppedEarly = true;
      }

      if ((choice === "iq" || choice === "full") && !stoppedEarly) {
        const scorerVer = iqScorerVersion(DEFAULT_IQ_LEVEL);
        const anchor = storeCorrupt
          ? {}
          : await probeStore.latestIqAnchor({
              accountKey: options.key,
              modelId,
              effectiveEffort,
              kind: "iq",
              scorerVersion: scorerVer,
            }, signal).catch((): { first?: IqProbeRecord; last?: IqProbeRecord } => ({}));
        const iq = await runIqProbe({
          modelId,
          effectiveEffort,
          signal,
          verifyBeforeRequest: options.verifyBeforeRequest,
          streamModel,
          onConsumption: options.onConsumption,
          timeoutMs: deps?.timeoutMs,
          now: options.now,
          level: DEFAULT_IQ_LEVEL,
          baseline: anchor.first,
          previousValid: anchor.last,
        });
        if (iq.record.status === "cancelled" || !options.isCurrent()) {
          if (state.routeSaved) state.iqCancelledAfterRouteSave = true;
          return undefined;
        }
        try {
          await probeStore.appendRecord({
            accountKey: options.key,
            modelId,
            effectiveEffort,
            kind: "iq",
            scorerVersion: iq.scorerVersion,
          }, iq.record, signal);
          state.iqSaved = true;
        } catch (error) {
          if (signal.aborted && isAbortError(error)) {
            if (state.routeSaved) state.iqCancelledAfterRouteSave = true;
            return undefined;
          }
          escalate("warning");
          summaryLines.push("警告：智力记录未保存。");
        }
        summaryLines.push(summarizeIq(iq.record, iq.driftMessages));
        if (iq.record.status === "stopped_403" || iq.record.status === "stopped_429" || iq.record.drift.length > 0 || iq.record.verdict === "untrustworthy") {
          escalate("warning");
        } else if (iq.record.status === "error") {
          escalate("error");
        }
      }
      return summaryLines.join("\n");
    },
  });

  if (taskResult.kind === "error") {
    return isAbortError(taskResult.error) ? downloadNotice : mergeDownloadNotice({ message: errorMessage(taskResult.error), tone: "error" });
  }
  if (taskResult.kind === "cancelled" && options.isCurrent()) {
    if (state.routeSaved && state.iqSaved) {
      return mergeDownloadNotice({
        message: [...summaryLines, "探测已取消（路由与智力记录已保存）。"].join(" · "),
        tone: state.tone,
      });
    }
    if (state.routeSaved) {
      const suffix = state.iqCancelledAfterRouteSave
        ? "智力探测已取消（路由记录已保存）。"
        : "探测已取消（路由记录已保存）。";
      const tone: PanelNoticeTone = state.tone === "error" ? "error" : "warning";
      return mergeDownloadNotice({
        message: [...summaryLines, suffix].join(" · "),
        tone,
      });
    }
    if (state.iqSaved) {
      return mergeDownloadNotice({
        message: [...summaryLines, "探测已取消（智力记录已保存）。"].join(" · "),
        tone: state.tone,
      });
    }
  }
  if (taskResult.kind === "completed" && taskResult.value && options.isCurrent()) {
    const cleanSave = state.tone === "info" &&
      (choice === "route" ? state.routeSaved : choice === "iq" ? state.iqSaved : state.routeSaved && state.iqSaved);
    const message = cleanSave
      ? `${choiceLabel}已保存`
      : taskResult.value.replaceAll("\n", " · ");
    return mergeDownloadNotice({ message, tone: state.tone });
  }
  return downloadNotice;
}

export async function handleDubiasDownload(ctx: ExtensionCommandContext, options: {
  isCurrent(): boolean;
  signal: AbortSignal;
  now(): number;
  dubiasDir?: string;
  fetchFn?: typeof fetch;
  updating: boolean;
  repairing?: boolean;
  localSha256?: string;
  validateStaged?: (stagedDir: string) => Promise<void>;
}): Promise<{ ready: boolean; notice?: string; tone?: PanelNoticeTone }> {
  const displayDir = options.dubiasDir ? terminalText(options.dubiasDir) : `${DUBIAS_DATA_DIR_NAME}/`;
  if (!options.updating) {
    const repairing = Boolean(options.repairing);
    const confirmed = await ctx.ui.confirm(
      repairing ? "修复 Dubias 参考库？" : "下载 Dubias 参考库？",
      [
        repairing ? "本地参考库校验失败，将使用固定版本修复。" : "",
        `版本：lmfpd-data@${PINNED_DUBIAS_DATA.packageVersion}`,
        `构建：${PINNED_DUBIAS_DATA.builtAt}`,
        `SHA-256: ${PINNED_DUBIAS_DATA.sha256}`,
        `保存位置：${displayDir}（目录 0700，文件 0600），后续离线校验。`,
      ].filter(Boolean).join("\n"),
      { signal: options.signal },
    );
    if (!confirmed || options.signal.aborted) return { ready: false };
    if (!options.isCurrent()) return { ready: false, notice: "探测已取消：当前账户或模型已变更。", tone: "warning" };
    const result = await runTask(ctx, {
      label: repairing ? "正在修复 Dubias 参考库…" : "正在下载 Dubias 参考库…",
      signal: options.signal,
      isCurrent: options.isCurrent,
      cancellable: true,
      onError: () => {},
      task: ({ signal }) => downloadDubiasData({
        dir: options.dubiasDir,
        signal,
        fetchFn: options.fetchFn,
        sources: PINNED_DUBIAS_DATA.sources,
        expectedSha256: PINNED_DUBIAS_DATA.sha256,
        validateStaged: options.validateStaged,
        now: options.now,
      }),
    });
    if (result.kind === "error") {
      return {
        ready: false,
        notice: isAbortError(result.error) ? undefined : errorMessage(result.error),
        ...(isAbortError(result.error) ? {} : { tone: "error" as const }),
      };
    }
    if (result.kind === "completed") {
      if (!options.isCurrent()) {
        return { ready: false, notice: "探测已取消：当前账户或模型已变更。", tone: "warning" };
      }
      return {
        ready: true,
        notice: `Dubias 参考库已${repairing ? "修复" : "就绪"}（${result.value.modelCount} 模型，${terminalText(result.value.builtAt.slice(0, 10))}）。`,
        tone: "info",
      };
    }
    return { ready: false };
  }

  const localReady = () => Boolean(readLocalDubiasData(options.dubiasDir));
  const preview = await runTask(ctx, {
    label: "正在检查 Dubias 清单…",
    signal: options.signal,
    isCurrent: options.isCurrent,
    cancellable: true,
    onError: () => {},
    task: ({ signal }) => fetchDubiasManifest({
      signal,
      fetchFn: options.fetchFn,
      sources: UPDATE_DUBIAS_SOURCES,
    }),
  });
  if (preview.kind === "error") {
    return {
      ready: localReady(),
      notice: isAbortError(preview.error) ? undefined : errorMessage(preview.error),
      ...(isAbortError(preview.error) ? {} : { tone: "error" as const }),
    };
  }
  if (preview.kind !== "completed" || !options.isCurrent()) return { ready: localReady() };
  const manifest = preview.value;
  if (options.localSha256 && manifest.sha256 === options.localSha256) {
    return {
      ready: true,
      notice: `Dubias 参考库已是最新（${manifest.modelCount} 模型，${terminalText(manifest.builtAt.slice(0, 10))}）。`,
      tone: "info",
    };
  }
  const confirmed = await ctx.ui.confirm(
    "更新 Dubias 参考库？",
    [
      `来源：${terminalText(new URL(manifest.source).host)}`,
      `构建：${terminalText(manifest.builtAt)}（${manifest.modelCount} 模型）`,
      `SHA-256: ${manifest.sha256}`,
      "请先核对上游摘要。",
      "校验成功前保留本地数据。",
    ].join("\n"),
    { signal: options.signal },
  );
  if (!confirmed || options.signal.aborted) return { ready: localReady() };
  if (!options.isCurrent()) return { ready: localReady(), notice: "探测已取消：当前账户或模型已变更。", tone: "warning" };
  const result = await runTask(ctx, {
    label: "正在下载 Dubias 参考库…",
    signal: options.signal,
    isCurrent: options.isCurrent,
    cancellable: true,
    onError: () => {},
    task: ({ signal }) => downloadDubiasData({
      dir: options.dubiasDir,
      signal,
      fetchFn: options.fetchFn,
      sources: [manifest.source],
      expectedSha256: manifest.sha256,
      validateStaged: options.validateStaged,
      now: options.now,
    }),
  });
  if (result.kind === "error") {
    return {
      ready: localReady(),
      notice: isAbortError(result.error) ? undefined : errorMessage(result.error),
      ...(isAbortError(result.error) ? {} : { tone: "error" as const }),
    };
  }
  if (result.kind === "completed" && options.isCurrent()) {
    return {
      ready: true,
      notice: `Dubias 参考库已更新（${result.value.modelCount} 模型，${terminalText(result.value.builtAt.slice(0, 10))}）。`,
      tone: "info",
    };
  }
  return { ready: localReady() };
}
