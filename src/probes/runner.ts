import { rmSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { type Api, type AssistantMessage, clampThinkingLevel, type Context, type Model, type ThinkingLevel, type Transport } from "@earendil-works/pi-ai";
import { type Analysis, type Challenge, generateChallenges, loadDetector, parseNumbers } from "lmfpd-sdk";
import { hasCodexConsumption, isQuotaHeaderResponse, observeCodexQuota, type QuotaWindow } from "../quota/windows.ts";
import { createTimeoutScope, isAbortError } from "../shared/async.ts";
import { readVerifiedDubiasBytesAsync, writeTempDubiasSnapshot } from "./dubias-data.ts";
import {
  buildTasks,
  detectIqDrift,
  EFFORT_DEFAULT,
  EFFORT_NONE,
  EFFORT_UNSET,
  generatorId,
  gradeAnswer,
  IQ_SYSTEM_PROMPT,
  type IqLevel,
  type IqTaskResult,
  randomSeed,
  scoreIqRound,
  taskPrompt,
} from "./iq-core.ts";
import {
  type IqProbeRecord,
  MAX_PROBE_ID_LEN,
  type ProbeRunStatus,
  type ProbeUsageSummary,
  ROUTE_MIN_CONFIDENCE,
  ROUTE_MIN_SAMPLES,
  type RouteProbeRecord,
} from "./store.ts";

export const LMFPD_SDK_VERSION = "0.4.0";
export const ROUTE_CHALLENGE_COUNT = 3;
export const DEFAULT_IQ_LEVEL: IqLevel = "quick";
export const ROUTE_MAX_TOKENS = 4096;
export const IQ_MAX_TOKENS = 16384;
export const DEFAULT_PROBE_CALL_TIMEOUT_MS = 180_000;

export type ProbeThinkingLevel = ThinkingLevel | "off";

export class ProbeAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeAuthError";
  }
}

export type VerifiedProbeTarget = {
  apiKey: string;
  model: Model<Api>;
  thinkingLevel: ProbeThinkingLevel;
  effectiveEffort: string;
};

export type RouteScorer = {
  builtAt: string;
  analyze(outputs: Array<{ text: string; expected_count: number }>, options?: { strict?: boolean }): Analysis;
};

export type ProbeStreamCall = (
  model: Model<Api>,
  context: Context,
  options: {
    apiKey: string;
    reasoning?: ThinkingLevel;
    maxTokens?: number;
    maxRetries?: number;
    transport?: Transport;
    signal: AbortSignal;
    onResponse?: (response: { status: number; headers: Record<string, string> }) => void;
    onProviderStreamEvent?: (data: unknown) => void;
  },
) => Promise<AssistantMessage>;

export type ProbeCommonOptions = {
  modelId: string;
  signal: AbortSignal;
  verifyBeforeRequest(signal: AbortSignal): Promise<VerifiedProbeTarget>;
  streamModel: ProbeStreamCall;
  onConsumption?(quota: QuotaWindow[] | undefined, pairedQuota: QuotaWindow[] | undefined): Promise<void>;
  timeoutMs?: number;
  now?(): number;
};

export type RouteProbeOutcome = {
  scorerVersion: string;
  record: RouteProbeRecord;
};

export type IqProbeOutcome = {
  scorerVersion: string;
  record: IqProbeRecord;
  driftMessages: string[];
};

export function routeScorerVersion(builtAt: string): string {
  return `lmfpd-sdk@${LMFPD_SDK_VERSION}:${builtAt}`;
}

export function iqScorerVersion(level: IqLevel = DEFAULT_IQ_LEVEL): string {
  return `iq@${generatorId(level)}:${level}`;
}

/** Matches lmfpd-sdk@0.4.0's unexported minimum accepted numbers rule. */
export function minimumRouteNumbers(expectedCount: number): number {
  return Math.max(80, Math.ceil(expectedCount * 0.55));
}

/** Bucket by the provider-effective effort so identical requests (e.g. minimal/low) stay together. */
export function effectiveThinkingLevel(
  model: Pick<Model<Api>, "reasoning"> & { thinkingLevelMap?: Partial<Record<ProbeThinkingLevel, string | null>> },
  level: ProbeThinkingLevel,
): string {
  if (!model.reasoning) return EFFORT_UNSET;
  const clamped = level === "off" ? "off" : clampThinkingLevel(model as Model<Api>, level);
  if (clamped === "off") {
    const mapped = model.thinkingLevelMap?.off;
    // Reasoning models with off:null omit the field (server default), distinct from non-reasoning "unset".
    if (mapped === null) return EFFORT_DEFAULT;
    if (typeof mapped === "string" && mapped) return mapped;
    return EFFORT_NONE;
  }
  const mapped = model.thinkingLevelMap?.[clamped];
  return typeof mapped === "string" && mapped ? mapped : clamped;
}

/** Verify SHA-256 under the Dubias directory lock and load from an ephemeral snapshot to avoid TOCTOU. */
export async function loadLocalRouteScorer(
  dir?: string,
  options: { signal?: AbortSignal; now?: () => number } = {},
): Promise<RouteScorer> {
  const verified = await readVerifiedDubiasBytesAsync(dir, options.signal);
  if (!verified) throw new Error("Dubias reference data is not downloaded or failed SHA-256 verification.");
  const snapshotDir = writeTempDubiasSnapshot(verified, options.now?.());
  try {
    return await loadDetector({ source: snapshotDir });
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
}

function emptyUsage(): ProbeUsageSummary {
  return { input: 0, output: 0, cacheRead: 0 };
}

function addUsage(target: ProbeUsageSummary, message: AssistantMessage | undefined): void {
  const usage = message?.usage;
  if (!usage) return;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  target.input += num(usage.input);
  target.output += num(usage.output);
  target.cacheRead += num(usage.cacheRead);
  if (typeof usage.reasoning === "number" && Number.isFinite(usage.reasoning) && usage.reasoning >= 0) {
    target.reasoning = (target.reasoning ?? 0) + Math.round(usage.reasoning);
  }
}

function clampProbeText(value: string): string {
  return value.length > MAX_PROBE_ID_LEN ? `${value.slice(0, MAX_PROBE_ID_LEN - 1)}…` : value;
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

function isFatalProbeStop(status: ProbeRunStatus, errorKind: string): boolean {
  return status === "cancelled" || status === "stopped_403" || status === "stopped_429" ||
    errorKind === "auth_changed" || errorKind === "timeout";
}

function classifyError(
  error: unknown,
  callerAborted: boolean,
  stopped?: ProbeRunStatus,
): { status: ProbeRunStatus; errorKind: string } {
  if (stopped === "stopped_403") return { status: "stopped_403", errorKind: "http_403" };
  if (stopped === "stopped_429") return { status: "stopped_429", errorKind: "http_429" };
  if (error instanceof ProbeAuthError) return { status: "error", errorKind: "auth_changed" };
  if (callerAborted && isAbortError(error)) return { status: "cancelled", errorKind: "cancelled" };
  if (isAbortError(error)) return { status: "error", errorKind: "timeout" };
  const msg = error instanceof Error ? error.message : String(error);
  if (/(?:HTTP|status)\s+403\b|\b403\s+forbidden\b|\b(?:request|access)\s+forbidden\b|^\s*forbidden\b/iu.test(msg)) {
    return { status: "stopped_403", errorKind: "http_403" };
  }
  if (/(?:HTTP|status)\s+429\b|\b429\s+too\s+many\s+requests\b|\b429\b(?=.*(?:rate|limit|quota))|rate[_ ]limit|usage[_ ]limit|chatgpt usage limit/iu.test(msg)) {
    return { status: "stopped_429", errorKind: "http_429" };
  }
  if (/timeout|timed out/iu.test(msg)) return { status: "error", errorKind: "timeout" };
  if (/fetch|network|ECONN|ENOTFOUND|EAI_AGAIN/iu.test(msg)) return { status: "error", errorKind: "network" };
  return { status: "error", errorKind: "http_error" };
}

type SingleCallResult =
  | { ok: true; text: string; message: AssistantMessage; latencyMs: number; truncated: boolean }
  | { ok: false; status: ProbeRunStatus; errorKind: string; latencyMs: number; dispatched: boolean; message?: AssistantMessage };

async function runSingleCall(
  options: ProbeCommonOptions,
  systemPrompt: string | undefined,
  userPrompt: string,
  maxTokens: number,
  rejectTruncated: boolean,
): Promise<SingleCallResult> {
  const now = options.now ?? (() => Date.now());
  let stopped: ProbeRunStatus | undefined;
  let quota: QuotaWindow[] | undefined;
  let pairedQuota: QuotaWindow[] | undefined;

  const observe = (source: Parameters<typeof observeCodexQuota>[1]) => {
    const next = observeCodexQuota({ quota, pairedQuota }, source, now());
    if (!next) return;
    quota = next.quota;
    pairedQuota = next.pairedQuota;
  };

  let target: VerifiedProbeTarget;
  try {
    options.signal.throwIfAborted();
    target = await options.verifyBeforeRequest(options.signal);
    options.signal.throwIfAborted();
  } catch (error) {
    if (options.signal.aborted) {
      return { ok: false, status: "cancelled", errorKind: "cancelled", latencyMs: 0, dispatched: false };
    }
    if (isAbortError(error)) {
      return { ok: false, status: "error", errorKind: "timeout", latencyMs: 0, dispatched: false };
    }
    return {
      ok: false,
      status: "error",
      errorKind: error instanceof ProbeAuthError ? "auth_changed" : "verify_failed",
      latencyMs: 0,
      dispatched: false,
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_CALL_TIMEOUT_MS;
  const scope = createTimeoutScope(
    options.signal,
    timeoutMs,
    () => new DOMException(`Timed out after ${Math.round(timeoutMs / 1000)}s during probe call.`, "TimeoutError"),
  );

  const startedAt = performance.now();
  let message: AssistantMessage;
  try {
    message = await options.streamModel(
      target.model,
      {
        ...(systemPrompt ? { systemPrompt } : {}),
        messages: [{ role: "user", content: [{ type: "text", text: userPrompt }], timestamp: now() }],
      },
      {
        apiKey: target.apiKey,
        ...(target.thinkingLevel !== "off" ? { reasoning: target.thinkingLevel } : {}),
        maxTokens,
        maxRetries: 0,
        transport: "sse",
        signal: scope.signal,
        onResponse(response) {
          if (response.status === 403) stopped = "stopped_403";
          else if (response.status === 429) stopped = "stopped_429";
          else if (isQuotaHeaderResponse(response.status, response.headers)) {
            observe({ headers: response.headers });
          }
        },
        onProviderStreamEvent(data) {
          observe({ event: data });
        },
      },
    );
  } catch (error) {
    const latencyMs = Math.max(0, performance.now() - startedAt);
    if (options.signal.aborted) return { ok: false, status: "cancelled", errorKind: "cancelled", latencyMs, dispatched: true };
    if (scope.timedOut()) return { ok: false, status: "error", errorKind: "timeout", latencyMs, dispatched: true };
    const classified = classifyError(error, false, stopped);
    return { ok: false, ...classified, latencyMs, dispatched: true };
  } finally {
    scope.dispose();
  }

  const latencyMs = Math.max(0, performance.now() - startedAt);
  if (hasCodexConsumption(message)) {
    // Always record confirmed consumption for the already-dispatched verified account.
    await options.onConsumption?.(quota, pairedQuota).catch(() => undefined);
  }
  if (options.signal.aborted) {
    return { ok: false, status: "cancelled", errorKind: "cancelled", latencyMs, dispatched: true, message };
  }
  if (scope.timedOut()) {
    return { ok: false, status: "error", errorKind: "timeout", latencyMs, dispatched: true, message };
  }
  if (stopped) {
    return {
      ok: false,
      status: stopped,
      errorKind: stopped === "stopped_403" ? "http_403" : "http_429",
      latencyMs,
      dispatched: true,
      message,
    };
  }
  if (message.stopReason === "aborted") {
    return { ok: false, status: "error", errorKind: "timeout", latencyMs, dispatched: true, message };
  }
  if (message.stopReason === "error") {
    const classified = classifyError(message.errorMessage ?? "Model returned error", false, undefined);
    return { ok: false, ...classified, latencyMs, dispatched: true, message };
  }
  if (message.stopReason === "toolUse") {
    return { ok: false, status: "error", errorKind: "tool_call", latencyMs, dispatched: true, message };
  }
  const truncated = message.stopReason === "length";
  if (truncated && rejectTruncated) {
    return { ok: false, status: "error", errorKind: "truncated", latencyMs, dispatched: true, message };
  }
  return { ok: true, text: extractAssistantText(message), message, latencyMs, truncated };
}

export async function runRouteProbe(
  options: ProbeCommonOptions & {
    scorer: RouteScorer;
    challenges?: Challenge[];
  },
): Promise<RouteProbeOutcome> {
  const now = options.now ?? (() => Date.now());
  const startedAt = performance.now();
  const challenges = options.challenges ?? generateChallenges(ROUTE_CHALLENGE_COUNT);
  const usage = emptyUsage();
  const outputs: Array<{ text: string; expected_count: number }> = [];
  let validSamples = 0;
  let truncatedSamples = 0;
  let minRequired = 0;
  let lastErrorKind: string | undefined;
  const scorerVersion = routeScorerVersion(options.scorer.builtAt);
  const stopRoute = (
    status: ProbeRunStatus,
    extra: { errorKind?: string; validCount?: number; diagnostics?: RouteProbeRecord["diagnostics"] } = {},
  ): RouteProbeOutcome => ({
    scorerVersion,
    record: {
      kind: "route",
      at: now(),
      status,
      validSamples: extra.validCount ?? validSamples,
      totalSamples: challenges.length,
      ...(truncatedSamples ? { truncatedSamples } : {}),
      verdict: status === "error" ? "error" : "stopped",
      top4: [],
      ...(extra.diagnostics ? { diagnostics: extra.diagnostics } : {}),
      latencyMs: Math.max(0, performance.now() - startedAt),
      usage,
      ...(extra.errorKind ? { errorKind: extra.errorKind } : {}),
    },
  });

  for (const challenge of challenges) {
    const minNumbers = minimumRouteNumbers(challenge.expected_count);
    minRequired = Math.max(minRequired, minNumbers);
    if (options.signal.aborted) return stopRoute("cancelled");
    // Match lmfpd-sdk: send no system/developer prompt so framing stays closer to the reference bank.
    const res = await runSingleCall(options, undefined, challenge.prompt, ROUTE_MAX_TOKENS, false);
    if (res.ok || res.message) addUsage(usage, res.message);
    if (!res.ok) {
      if (isFatalProbeStop(res.status, res.errorKind)) {
        return stopRoute(res.status, { errorKind: res.errorKind });
      }
      lastErrorKind = res.errorKind;
      continue;
    }
    if (res.truncated) truncatedSamples += 1;
    outputs.push({ text: res.text, expected_count: challenge.expected_count });
    if (parseNumbers(res.text).length >= minNumbers) validSamples += 1;
  }

  if (options.signal.aborted) return stopRoute("cancelled");
  if (!outputs.length || validSamples === 0) {
    return stopRoute("error", {
      validCount: 0,
      diagnostics: { accepted: 0, total: challenges.length, minNumbers: minRequired },
      errorKind: outputs.length > 0
        ? (outputs.some((o) => o.text.trim().length > 0) ? "too_few_numbers" : "empty_reply")
        : (lastErrorKind ?? "empty_reply"),
    });
  }

  let analysis: Analysis;
  try {
    analysis = options.scorer.analyze(outputs, { strict: false });
  } catch {
    return stopRoute("error", {
      diagnostics: { accepted: validSamples, total: challenges.length, minNumbers: minRequired },
      errorKind: "scoring_failed",
    });
  }
  const latencyMs = Math.max(0, performance.now() - startedAt);

  const configuredIndex = analysis.results.findIndex((item) => item.model === options.modelId);
  const configuredRank = configuredIndex >= 0 ? configuredIndex + 1 : undefined;
  const calibrated = analysis.used_outputs >= ROUTE_MIN_SAMPLES && analysis.probability_status === "reference_calibrated" && analysis.probability !== null;
  const confident = calibrated && (analysis.probability ?? 0) >= ROUTE_MIN_CONFIDENCE;
  const margin = analysis.results.length >= 2 ? analysis.results[0].score - analysis.results[1].score : undefined;

  let verdict: RouteProbeRecord["verdict"];
  if (analysis.decision === "unscorable" || analysis.decision === "not_model" || !analysis.results.length || !confident) {
    verdict = "inconclusive";
  } else if (analysis.prediction === options.modelId) {
    verdict = "match";
  } else if (configuredRank !== undefined) {
    verdict = "mismatch";
  } else {
    verdict = "inconclusive";
  }

  return {
    scorerVersion,
    record: {
      kind: "route",
      at: now(),
      status: "ok",
      validSamples: Math.min(analysis.used_outputs, challenges.length),
      totalSamples: challenges.length,
      ...(truncatedSamples ? { truncatedSamples } : {}),
      ...(analysis.prediction ? { prediction: clampProbeText(analysis.prediction) } : {}),
      ...(analysis.prediction_name ? { predictionName: clampProbeText(analysis.prediction_name) } : {}),
      ...(analysis.probability !== null ? { probability: analysis.probability } : {}),
      probabilityStatus: analysis.probability_status,
      ...(margin !== undefined ? { margin } : {}),
      ...(configuredRank !== undefined ? { configuredRank } : {}),
      verdict,
      top4: analysis.results.slice(0, 4).map((item) => ({
        model: clampProbeText(item.model),
        name: clampProbeText(item.display_name),
        score: item.score,
      })),
      ...(analysis.sequence ? {
        sequence: {
          autocorrelation: analysis.sequence.autocorrelation,
          smallStepShare: analysis.sequence.small_step_share,
          modelLike: analysis.sequence.model_like,
        },
      } : {}),
      diagnostics: { accepted: Math.min(analysis.used_outputs, challenges.length), total: challenges.length, minNumbers: minRequired },
      latencyMs,
      usage,
    },
  };
}

export async function runIqProbe(
  options: ProbeCommonOptions & {
    effectiveEffort: string;
    level?: IqLevel;
    seed?: number;
    baseline?: IqProbeRecord;
    previousValid?: IqProbeRecord;
  },
): Promise<IqProbeOutcome> {
  const now = options.now ?? (() => Date.now());
  const startedAt = performance.now();
  const level = options.level ?? DEFAULT_IQ_LEVEL;
  const seed = options.seed ?? randomSeed();
  const genId = generatorId(level);
  const scorerVersion = iqScorerVersion(level);
  const tasks = buildTasks(seed, level);
  const usage = emptyUsage();
  const results: IqTaskResult[] = [];
  let dispatchedCalls = 0;
  const stopIq = (
    status: ProbeRunStatus,
    extra: { errorKind?: string; extraError?: number } = {},
  ): IqProbeOutcome => ({
    scorerVersion,
    driftMessages: [],
    record: {
      kind: "iq",
      at: now(),
      status,
      seed,
      level,
      generatorId: genId,
      score: null,
      l1: null,
      l2: null,
      l3: null,
      errors: results.filter((r) => !!r.meta.error).length + (extra.extraError ?? 0),
      calls: dispatchedCalls,
      reasoningMedian: null,
      reasoningZeroShare: null,
      tokensPerSecond: null,
      verdict: status === "error" ? "error" : "stopped",
      drift: [],
      latencyMs: Math.max(0, performance.now() - startedAt),
      usage,
      ...(extra.errorKind ? { errorKind: extra.errorKind } : {}),
    },
  });

  for (const task of tasks) {
    if (options.signal.aborted) return stopIq("cancelled");
    const res = await runSingleCall(options, IQ_SYSTEM_PROMPT.en, taskPrompt(task, "en"), IQ_MAX_TOKENS, true);
    if (res.ok || res.dispatched) dispatchedCalls += 1;
    if (res.ok || res.message) addUsage(usage, res.message);
    if (!res.ok) {
      if (isFatalProbeStop(res.status, res.errorKind)) {
        const extraError = res.status !== "cancelled" && res.dispatched ? 1 : 0;
        return stopIq(res.status, { errorKind: res.errorKind, extraError });
      }
      results.push({ id: task.id, pass: false, meta: { latencyMs: res.latencyMs, error: res.errorKind } });
      continue;
    }
    const u = res.message.usage;
    results.push({
      id: task.id,
      pass: gradeAnswer(task, res.text),
      meta: {
        promptTokens: typeof u?.input === "number" && Number.isFinite(u.input) ? u.input : undefined,
        completionTokens: typeof u?.output === "number" && Number.isFinite(u.output) ? u.output : undefined,
        reasoningTokens: typeof u?.reasoning === "number" && Number.isFinite(u.reasoning) ? u.reasoning : undefined,
        latencyMs: res.latencyMs,
      },
    });
  }

  if (options.signal.aborted) return stopIq("cancelled");
  const latencyMs = Math.max(0, performance.now() - startedAt);

  const scored = scoreIqRound(tasks, results, options.modelId, { thinkingLevel: options.effectiveEffort });
  const verdict: IqProbeRecord["verdict"] = scored.inconclusive ? "inconclusive" : scored.verdict;
  const curSnap = {
    level,
    generatorId: genId,
    score: scored.score,
    reasoningMedian: scored.reasoningMedian,
    verdict,
  };
  const merged = new Map<string, { message: string; strong: boolean }>();
  if (!scored.inconclusive) {
    for (const [label, ref] of [["baseline", options.baseline], ["previous", options.previousValid]] as const) {
      if (!ref) continue;
      for (const item of detectIqDrift(ref, curSnap)) {
        const existing = merged.get(item.kind);
        if (!existing || (item.strong && !existing.strong)) {
          merged.set(item.kind, { message: `${item.message} (${label})`, strong: item.strong });
        }
      }
    }
  }
  const drift = [...merged.keys()];
  const driftMessages = [...merged.values()].map((item) => item.message);

  return {
    scorerVersion,
    driftMessages,
    record: {
      kind: "iq",
      at: now(),
      status: "ok",
      seed,
      level,
      generatorId: genId,
      score: scored.score,
      l1: scored.l1,
      l2: scored.l2,
      l3: scored.l3,
      errors: scored.errors,
      calls: scored.calls,
      reasoningMedian: scored.reasoningMedian,
      reasoningZeroShare: scored.reasoningZeroShare,
      tokensPerSecond: scored.tokensPerSecond,
      verdict,
      drift,
      latencyMs,
      usage,
    },
  };
}
