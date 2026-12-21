import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type AccountStorageBackend, FileAccountStorageBackend, serializeStorage } from "../shared/storage.ts";
import { isRecord } from "../shared/values.ts";

export const PROBE_STORE_FILE = "pi-codex-probes.json";
export const MAX_PROBE_ID_LEN = 128;
export const ROUTE_MIN_SAMPLES = 3;
export const ROUTE_MIN_CONFIDENCE = 0.6;
const MAX_RECORDS_PER_BUCKET = 20;
const MAX_BUCKETS = 100;
const MAX_KEY_LEN = 256;
const MAX_DRIFT_ITEMS = 16;

export type ProbeKind = "route" | "iq";
export type ProbeRunStatus = "ok" | "cancelled" | "stopped_403" | "stopped_429" | "error";

export type ProbeUsageSummary = {
  input: number;
  output: number;
  cacheRead: number;
  reasoning?: number;
};

export type RouteCandidate = {
  model: string;
  name: string;
  score: number;
};

export type RouteSequenceSummary = {
  autocorrelation: number;
  smallStepShare: number;
  modelLike: boolean;
};

export type RouteDiagnosticsSummary = {
  accepted: number;
  total: number;
  minNumbers: number;
};

export type RouteProbeRecord = {
  kind: "route";
  at: number;
  status: ProbeRunStatus;
  validSamples: number;
  totalSamples: number;
  truncatedSamples?: number;
  prediction?: string;
  predictionName?: string;
  probability?: number;
  probabilityStatus?: "unavailable" | "reference_calibrated";
  margin?: number;
  configuredRank?: number;
  verdict: "match" | "mismatch" | "inconclusive" | "stopped" | "error";
  top4: RouteCandidate[];
  sequence?: RouteSequenceSummary;
  diagnostics?: RouteDiagnosticsSummary;
  latencyMs: number;
  usage: ProbeUsageSummary;
  errorKind?: string;
};

export type IqProbeRecord = {
  kind: "iq";
  at: number;
  status: ProbeRunStatus;
  seed: number;
  level: "quick" | "standard" | "full";
  generatorId: string;
  score: number | null;
  l1: number | null;
  l2: number | null;
  l3: number | null;
  errors: number;
  calls: number;
  reasoningMedian: number | null;
  reasoningZeroShare: number | null;
  tokensPerSecond: number | null;
  verdict: "trustworthy" | "questionable" | "untrustworthy" | "inconclusive" | "stopped" | "error";
  drift: string[];
  latencyMs: number;
  usage: ProbeUsageSummary;
  errorKind?: string;
};

export type ProbeRecord = RouteProbeRecord | IqProbeRecord;

export type ProbeBucketKeyParts = {
  accountKey: string;
  modelId: string;
  effectiveEffort: string;
  kind: ProbeKind;
  scorerVersion: string;
};

export type ProbeBucket = ProbeBucketKeyParts & {
  updatedAt: number;
  baseline?: IqProbeRecord;
  records: ProbeRecord[];
};

export type ProbeStoreData = {
  version: 1;
  buckets: Record<string, ProbeBucket>;
};

export type RouteBucketStats = {
  totalRuns: number;
  validRuns: number;
  matchCount: number;
  mismatchCount: number;
  inconclusiveCount: number;
  recentTop1: string[];
  last?: RouteProbeRecord;
};

export type IqBucketStats = {
  totalRuns: number;
  validRuns: number;
  baselineAt?: number;
  baselineScore?: number;
  baselineReasoningMedian?: number | null;
  avgScore?: number;
  minScore?: number;
  maxScore?: number;
  driftCount: number;
  last?: IqProbeRecord;
};

export function probeBucketId(parts: ProbeBucketKeyParts): string {
  return JSON.stringify([parts.accountKey, parts.modelId, parts.effectiveEffort, parts.kind, parts.scorerVersion]);
}

export function emptyProbeStoreData(): ProbeStoreData {
  return { version: 1, buckets: Object.create(null) };
}

function isValidIqAnchor(record: ProbeRecord): record is IqProbeRecord {
  return record.kind === "iq" && record.status === "ok" && record.score !== null &&
    (record.verdict === "trustworthy" || record.verdict === "questionable" || record.verdict === "untrustworthy");
}

export class ProbeStoreCorruptError extends Error {
  constructor() {
    super(`Cannot verify ${PROBE_STORE_FILE}. Probe history is disabled.`);
    this.name = "ProbeStoreCorruptError";
  }
}

export class ProbeStore {
  private readonly backend: AccountStorageBackend;

  constructor(backend: AccountStorageBackend = new FileAccountStorageBackend(join(getAgentDir(), PROBE_STORE_FILE))) {
    this.backend = backend;
  }

  watchWrites(onWrite: () => void): (() => void) | undefined {
    try {
      return this.backend.watchWrites?.(onWrite);
    } catch {
      return undefined;
    }
  }

  /** UI-only snapshot read. */
  async readForDisplay(signal: AbortSignal): Promise<ProbeStoreData> {
    signal.throwIfAborted();
    if (this.backend instanceof FileAccountStorageBackend) return parseProbeStore(this.backend.readSnapshot());
    return this.readAsync(signal);
  }

  async readAsync(signal?: AbortSignal): Promise<ProbeStoreData> {
    return serializeStorage(this.backend, () => this.backend.readAsync(async (raw) => parseProbeStore(raw), signal), signal);
  }

  async appendRecord(parts: ProbeBucketKeyParts, record: ProbeRecord, signal?: AbortSignal): Promise<ProbeStoreData> {
    return serializeStorage(this.backend, () => this.backend.withLockAsync(async (raw) => {
      const data = parseProbeStore(raw);
      const id = probeBucketId(parts);
      const existing = data.buckets[id];
      const records = [...(existing?.records ?? []), record].slice(-MAX_RECORDS_PER_BUCKET);
      const baseline = parts.kind === "iq"
        ? (existing?.baseline ?? existing?.records.find(isValidIqAnchor) ?? (isValidIqAnchor(record) ? record : undefined))
        : undefined;
      data.buckets[id] = {
        ...parts,
        updatedAt: Math.max(existing?.updatedAt ?? -Infinity, record.at),
        ...(baseline ? { baseline } : {}),
        records,
      };
      trimBuckets(data.buckets);
      const next = normalizeProbeStore(data);
      return { result: next, next: `${JSON.stringify(next, null, 2)}\n` };
    }, signal), signal);
  }

  async latestIqAnchor(parts: ProbeBucketKeyParts, signal?: AbortSignal): Promise<{
    first?: IqProbeRecord;
    last?: IqProbeRecord;
  }> {
    const data = await this.readAsync(signal);
    const bucket = data.buckets[probeBucketId(parts)];
    const valid = (bucket?.records ?? []).filter(isValidIqAnchor);
    return { first: bucket?.baseline ?? valid[0], last: valid.at(-1) };
  }
}

export function computeRouteStats(bucket: ProbeBucket | undefined): RouteBucketStats {
  const records = (bucket?.records ?? []).filter((r): r is RouteProbeRecord => r.kind === "route");
  const calibrated = records.filter((r) => r.status === "ok" && (r.verdict === "match" || r.verdict === "mismatch"));
  return {
    totalRuns: records.length,
    validRuns: calibrated.length,
    matchCount: calibrated.filter((r) => r.verdict === "match").length,
    mismatchCount: calibrated.filter((r) => r.verdict === "mismatch").length,
    inconclusiveCount: records.filter((r) => r.verdict === "inconclusive").length,
    recentTop1: calibrated.slice(-5).map((r) => r.prediction!).filter(Boolean),
    last: records.at(-1),
  };
}

export function computeIqStats(bucket: ProbeBucket | undefined): IqBucketStats {
  const records = (bucket?.records ?? []).filter((r): r is IqProbeRecord => r.kind === "iq");
  const valid = records.filter(isValidIqAnchor);
  const scores = valid.map((r) => r.score!);
  const baseline = bucket?.baseline ?? valid[0];
  return {
    totalRuns: records.length,
    validRuns: valid.length,
    baselineAt: baseline?.at,
    baselineScore: baseline?.score ?? undefined,
    baselineReasoningMedian: baseline?.reasoningMedian,
    avgScore: scores.length ? Math.round(scores.reduce((sum, n) => sum + n, 0) / scores.length) : undefined,
    minScore: scores.length ? Math.min(...scores) : undefined,
    maxScore: scores.length ? Math.max(...scores) : undefined,
    driftCount: records.filter((r) => r.drift.length > 0).length,
    last: records.at(-1),
  };
}

export function accountProbeBuckets(
  data: ProbeStoreData | undefined,
  accountKey: string,
  filter?: { modelId?: string; effectiveEffort?: string },
): ProbeBucket[] {
  if (!data) return [];
  return Object.values(data.buckets)
    .filter((b) =>
      b.accountKey === accountKey &&
      (!filter?.modelId || b.modelId === filter.modelId) &&
      (!filter?.effectiveEffort || b.effectiveEffort === filter.effectiveEffort))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function trimBuckets(buckets: Record<string, ProbeBucket>): void {
  const entries = Object.entries(buckets);
  if (entries.length <= MAX_BUCKETS) return;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  for (const [id] of entries.slice(MAX_BUCKETS)) delete buckets[id];
}

function parseProbeStore(raw: string | undefined): ProbeStoreData {
  if (raw === undefined) return emptyProbeStoreData();
  try {
    return normalizeProbeStore(JSON.parse(raw));
  } catch {
    throw new ProbeStoreCorruptError();
  }
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const nonNegInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const optFinite = (n: unknown): boolean => n === undefined || finite(n);
const optUnit = (n: unknown): boolean => n === undefined || (finite(n) && n >= 0 && n <= 1);
const nullableUnit = (n: unknown): boolean => n === null || (finite(n) && n >= 0 && n <= 1);
const nullableScore = (n: unknown): boolean => n === null || (finite(n) && n >= 0 && n <= 100);
const nullableNonNegFinite = (n: unknown): boolean => n === null || (finite(n) && n >= 0);
const shortString = (s: unknown, max = MAX_PROBE_ID_LEN): s is string => typeof s === "string" && s.length > 0 && s.length <= max;
const optShortString = (s: unknown, max = MAX_PROBE_ID_LEN): boolean => s === undefined || (typeof s === "string" && s.length <= max);

const VALID_STATUSES = new Set<ProbeRunStatus>(["ok", "cancelled", "stopped_403", "stopped_429", "error"]);
const VALID_ROUTE_VERDICTS = new Set(["match", "mismatch", "inconclusive", "stopped", "error"]);
const VALID_IQ_VERDICTS = new Set(["trustworthy", "questionable", "untrustworthy", "inconclusive", "stopped", "error"]);
const VALID_IQ_LEVELS = new Set(["quick", "standard", "full"]);

function statusMatchesVerdict(status: ProbeRunStatus, verdict: string, okVerdicts: readonly string[]): boolean {
  if (status === "ok") return okVerdicts.includes(verdict);
  if (status === "error") return verdict === "error";
  return verdict === "stopped";
}

function validUsage(u: unknown): u is ProbeUsageSummary {
  return isRecord(u) && nonNegInt(u.input) && nonNegInt(u.output) && nonNegInt(u.cacheRead) &&
    (u.reasoning === undefined || nonNegInt(u.reasoning));
}

function validSequence(seq: unknown): boolean {
  return seq === undefined || (isRecord(seq) && finite(seq.autocorrelation) && finite(seq.smallStepShare) &&
    seq.smallStepShare >= 0 && seq.smallStepShare <= 1 && typeof seq.modelLike === "boolean");
}

function validDiagnostics(diag: unknown): boolean {
  return diag === undefined || (isRecord(diag) && nonNegInt(diag.accepted) && nonNegInt(diag.total) &&
    nonNegInt(diag.minNumbers) && diag.accepted <= diag.total);
}

function validRecord(r: unknown): r is ProbeRecord {
  if (!isRecord(r) || !finite(r.at) || !VALID_STATUSES.has(r.status as ProbeRunStatus) ||
      !finite(r.latencyMs) || r.latencyMs < 0 || !validUsage(r.usage) || !optShortString(r.errorKind, 64)) return false;
  if (r.kind === "route") {
    if (typeof r.verdict !== "string" || !VALID_ROUTE_VERDICTS.has(r.verdict) ||
        !statusMatchesVerdict(r.status as ProbeRunStatus, r.verdict, ["match", "mismatch", "inconclusive"])) {
      return false;
    }
    const decided = r.verdict === "match" || r.verdict === "mismatch";
    const decisionValid = !decided || (r.status === "ok" && (r.validSamples as number) >= ROUTE_MIN_SAMPLES &&
      shortString(r.prediction) && r.probabilityStatus === "reference_calibrated" &&
      finite(r.probability) && r.probability >= ROUTE_MIN_CONFIDENCE);
    return decisionValid &&
      nonNegInt(r.validSamples) && nonNegInt(r.totalSamples) && r.validSamples <= r.totalSamples &&
      (r.truncatedSamples === undefined || (nonNegInt(r.truncatedSamples) && r.truncatedSamples <= r.totalSamples)) &&
      optShortString(r.prediction) && optShortString(r.predictionName) && optUnit(r.probability) && optFinite(r.margin) &&
      (r.probabilityStatus === undefined || r.probabilityStatus === "unavailable" || r.probabilityStatus === "reference_calibrated") &&
      (r.configuredRank === undefined || (nonNegInt(r.configuredRank) && r.configuredRank >= 1)) &&
      Array.isArray(r.top4) && r.top4.length <= 4 &&
      r.top4.every((c) => isRecord(c) && shortString(c.model) && shortString(c.name) && finite(c.score)) &&
      validSequence(r.sequence) && validDiagnostics(r.diagnostics);
  }
  if (r.kind === "iq") {
    if (typeof r.verdict !== "string" || !VALID_IQ_VERDICTS.has(r.verdict) ||
        !statusMatchesVerdict(r.status as ProbeRunStatus, r.verdict, ["trustworthy", "questionable", "untrustworthy", "inconclusive"])) {
      return false;
    }
    const scoredVerdict = r.verdict === "trustworthy" || r.verdict === "questionable" || r.verdict === "untrustworthy";
    if (scoredVerdict && r.score === null) return false;
    if (r.status !== "ok" && r.score !== null) return false;
    return nonNegInt(r.seed) && r.seed >= 1 &&
      typeof r.level === "string" && VALID_IQ_LEVELS.has(r.level) && shortString(r.generatorId, 64) &&
      nullableScore(r.score) && nullableUnit(r.l1) && nullableUnit(r.l2) && nullableUnit(r.l3) &&
      nonNegInt(r.errors) && nonNegInt(r.calls) && r.errors <= r.calls &&
      nullableNonNegFinite(r.reasoningMedian) && nullableUnit(r.reasoningZeroShare) && nullableNonNegFinite(r.tokensPerSecond) &&
      Array.isArray(r.drift) && r.drift.length <= MAX_DRIFT_ITEMS && r.drift.every((d) => shortString(d, 64));
  }
  return false;
}

function normalizeProbeStore(value: unknown): ProbeStoreData {
  const invalid = () => new Error("Invalid probe store.");
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.buckets)) throw invalid();
  const data = emptyProbeStoreData();
  for (const [id, raw] of Object.entries(value.buckets)) {
    if (!isRecord(raw) || !shortString(raw.accountKey, MAX_KEY_LEN) || !shortString(raw.modelId) ||
        !shortString(raw.effectiveEffort, 64) || (raw.kind !== "route" && raw.kind !== "iq") ||
        !shortString(raw.scorerVersion) || !finite(raw.updatedAt) ||
        !Array.isArray(raw.records) || !raw.records.every((r) => validRecord(r) && r.kind === raw.kind)) {
      throw invalid();
    }
    if (raw.baseline !== undefined && (raw.kind !== "iq" || !validRecord(raw.baseline) || !isValidIqAnchor(raw.baseline))) {
      throw invalid();
    }
    const parts: ProbeBucketKeyParts = {
      accountKey: raw.accountKey,
      modelId: raw.modelId,
      effectiveEffort: raw.effectiveEffort,
      kind: raw.kind,
      scorerVersion: raw.scorerVersion,
    };
    if (probeBucketId(parts) !== id) throw invalid();
    const records = raw.records.slice(-MAX_RECORDS_PER_BUCKET);
    const baseline = raw.baseline as IqProbeRecord | undefined;
    data.buckets[id] = { ...parts, updatedAt: raw.updatedAt, ...(baseline ? { baseline } : {}), records };
  }
  trimBuckets(data.buckets);
  return data;
}
