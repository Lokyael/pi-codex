import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { zstdCompressSync } from "node:zlib";
import { setTimeout as wait } from "node:timers/promises";
import { getKeybindings, type Component } from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Analysis } from "lmfpd-sdk";
import piCodexExtension from "../src/index.ts";
import { AccountStore } from "../src/accounts/store.ts";
import { quotaKey } from "../src/quota/client.ts";
import { UsageCacheStore } from "../src/quota/store.ts";
import {
  downloadDubiasData,
  fetchDubiasManifest,
  PINNED_DUBIAS_DATA,
  readLocalDubiasData,
  readLocalDubiasMeta,
  readVerifiedDubiasBytes,
  readVerifiedDubiasBytesAsync,
  writeTempDubiasSnapshot,
} from "../src/probes/dubias-data.ts";
import { buildTasks, detectIqDrift, extractAnswer, generatorId, gradeAnswer, modelClass, scoreIqRound } from "../src/probes/iq-core.ts";
import {
  effectiveThinkingLevel,
  IQ_MAX_TOKENS,
  iqScorerVersion,
  LMFPD_SDK_VERSION,
  minimumRouteNumbers,
  ProbeAuthError,
  type ProbeStreamCall,
  ROUTE_MAX_TOKENS,
  type RouteScorer,
  runIqProbe,
  runRouteProbe,
} from "../src/probes/runner.ts";
import {
  computeIqStats,
  computeRouteStats,
  MAX_PROBE_ID_LEN,
  probeBucketId,
  ProbeStore,
  ProbeStoreCorruptError,
} from "../src/probes/store.ts";
import { formatProbeInline } from "../src/ui/format.ts";
import { formatHistoryLines, handleDubiasDownload, runProbeMenu } from "../src/ui/probe-action.ts";
import { clampThinkingLevel } from "./pi-stubs.ts";
import { FileAccountStorageBackend, withAsyncPathLock } from "../src/shared/storage.ts";
import { createTimeoutScope } from "../src/shared/async.ts";
import {
  codexModel,
  createMockCodexAdapter,
  createMockPiHarness,
  InMemoryAccountStorageBackend,
  makeOAuthCredential,
  makeTempDir,
} from "./test-helpers.ts";

const esc = "\x1b";
const up = "\x1b[A";
const theme = { fg: (_color: string, text: string) => text };

const gpt62Model = {
  ...codexModel,
  thinkingLevelMap: { off: null, minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};

function assistantReply(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: codexModel.id,
    usage: {
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      reasoning: 220,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

function fakeScorer(analysis: Partial<Analysis>, builtAt = "2026-12-18T17:45:14.810Z"): RouteScorer {
  return {
    builtAt,
    analyze: () => ({
      decision: "scored",
      prediction: codexModel.id,
      prediction_name: "gpt-6.2-sol",
      family_prediction: "gpt",
      family_prediction_name: "GPT",
      results: [
        { model: codexModel.id, display_name: "gpt-6.2-sol", family: "gpt", family_name: "GPT", score: 0.92, probability: 0.95 },
        { model: "gpt-5.6-luna", display_name: "gpt-5.6-luna", family: "gpt", family_name: "GPT", score: 0.41, probability: 0.05 },
      ],
      ranking_score: 0.92,
      probability: 0.95,
      probability_status: "reference_calibrated",
      probability_scope: "reference_bank",
      calibration: null,
      used_outputs: 3,
      diagnostics: [],
      sequence: { autocorrelation: 0.05, small_step_share: 0.12, model_like: true },
      method: "shared-v2",
      model_version: { base_sha256: "abc" },
      evidence: { insufficient: false, label: "ok", reason: "", threshold: null, method: "shared-v2" },
      ...analysis,
    }),
  };
}

function makeBundleFetch(detectorRaw: Buffer, overrides: { sha256?: string; partName?: string; redirected?: boolean; declaredBytes?: number } = {}) {
  const sha256 = overrides.sha256 ?? createHash("sha256").update(detectorRaw).digest("hex");
  const compressed = zstdCompressSync(detectorRaw);
  const partName = overrides.partName ?? "shared_detector.bin.test.0.zst";
  const bundle = JSON.stringify({
    schema: "lmfpd-data-v1",
    detector_schema: "shared-detector-v2",
    built_at: "2026-12-18T17:45:14.810Z",
    models: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.3-astra" }],
    files: { "shared_detector.bin": { parts: [partName], sha256, bytes: overrides.declaredBytes ?? compressed.byteLength } },
  });
  return async (url: string | URL | Request) => {
    const href = String(url);
    const body = href.endsWith("bundle.json") ? Buffer.from(bundle) : compressed;
    const response = new Response(body, { status: 200 });
    if (overrides.redirected) Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await wait(5);
  }
  assert.fail("Condition not reached in time");
}

it("generates deterministic quick IQ tasks, grades tightly, handles reasoning=0/off, and detects drift", () => {
  const tasksA = buildTasks(42, "quick");
  const tasksB = buildTasks(42, "quick");
  const tasksC = buildTasks(43, "quick");
  assert.equal(tasksA.length, 12);
  assert.deepEqual(tasksA, tasksB);
  assert.notDeepEqual(tasksA, tasksC);
  assert.equal(generatorId("quick"), "1.c8c143d8f8f6");

  assert.equal(extractAnswer("ANSWER: \\boxed{\\text{123}}"), "123");
  for (const task of tasksA) {
    assert.equal(gradeAnswer(task, `work...\nANSWER: ${task.answer}`), true);
    assert.equal(gradeAnswer(task, `最终答案：\`${task.answer}\``), true);
    const wrong = task.grade === "set"
      ? (task.answer === "none" ? "Ann" : "none")
      : task.grade === "weekday"
        ? (task.answer === "Monday" ? "Tuesday" : "Monday")
        : `${task.answer}9`;
    assert.equal(gradeAnswer(task, `ANSWER: ${wrong}`), false, `expected wrong answer to fail for ${task.id}`);
  }
  const intTask = tasksA.find((t) => t.grade === "int")!;
  assert.equal(gradeAnswer(intTask, `ANSWER: ${intTask.answer} or 99999`), false);
  assert.equal(gradeAnswer(intTask, "ANSWER: 1 2"), false);
  assert.equal(gradeAnswer({ ...intTask, answer: "0" }, "ANSWER: -0"), true);
  assert.equal(gradeAnswer({ ...intTask, answer: "1234567" }, "ANSWER: 1,234_567"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "weekday", answer: "Monday" }, "ANSWER: not Monday, it is Tuesday"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "weekday", answer: "Monday" }, "ANSWER: it isn't Monday"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "weekday", answer: "Monday" }, "ANSWER: Monday 星期二"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: none of Ann or Ben"), true);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: none of Ann or Ben are knights"), true);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: none of them are knaves"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: none of them can be determined"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: none of Ann's statements are true"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: None of the statements are true, so Ann is a knight"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: 无赖"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: 无法确定"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "none" }, "ANSWER: 无解"), false);
  assert.equal(gradeAnswer({ ...intTask, grade: "set", answer: "Ann" }, "ANSWER: Ann; none of the others are knights"), true);

  assert.deepEqual(modelClass("gpt-10"), { frontier: true, reasoning: true });
  assert.deepEqual(modelClass("gpt-6.2-mini"), { frontier: false, reasoning: false });

  // High-accuracy round with reasoning=0 (Pi maps omitted field to 0) stays trustworthy with a note.
  const zeroHigh = scoreIqRound(tasksA, tasksA.map((t) => ({
    id: t.id, pass: true, meta: { completionTokens: 120, reasoningTokens: 0, latencyMs: 1000 },
  })), "gpt-6.2-sol");
  assert.equal(zeroHigh.score, 100);
  assert.equal(zeroHigh.verdict, "trustworthy");
  assert.ok(zeroHigh.flags.some((f) => f.kind === "reasoning" && f.note));

  // thinkingLevel "off" skips reasoning-token penalties completely.
  const offPerfect = scoreIqRound(tasksA, tasksA.map((t) => ({
    id: t.id, pass: true, meta: { completionTokens: 120, reasoningTokens: 0, latencyMs: 1000 },
  })), "gpt-6.2-sol", { thinkingLevel: "unset" });
  assert.equal(offPerfect.verdict, "trustworthy");
  assert.equal(offPerfect.flags.length, 0);

  // Low hard accuracy + 0 reasoning tokens stays strong untrustworthy.
  const weak = scoreIqRound(tasksA, tasksA.map((t) => ({
    id: t.id, pass: t.level < 3, meta: { completionTokens: 80, reasoningTokens: 0, latencyMs: 500 },
  })), "gpt-6.2-sol", { thinkingLevel: "low" });
  assert.equal(weak.verdict, "untrustworthy");
  assert.ok(weak.flags.some((f) => f.kind === "hard" && f.strong));
  assert.ok(weak.flags.some((f) => f.kind === "reasoning" && f.strong));

  const genId = generatorId("quick");
  const drift = detectIqDrift(
    { level: "quick", generatorId: genId, score: 90, reasoningMedian: 500, verdict: "trustworthy" },
    { level: "quick", generatorId: genId, score: 60, reasoningMedian: 100, verdict: "untrustworthy" },
  );
  assert.deepEqual(drift.map((d) => d.kind), ["iq-score", "iq-reasoning", "iq-verdict"]);
  assert.deepEqual(detectIqDrift(
    { level: "quick", generatorId: "1.000000000000", score: 90, reasoningMedian: null, verdict: "trustworthy" },
    { level: "quick", generatorId: genId, score: 50, reasoningMedian: null, verdict: "trustworthy" },
  ), []);
});

it("hardens Dubias download with lm.ikale.io first, staging swap, snapshot loading, and symlink rejection", async () => {
  assert.equal(PINNED_DUBIAS_DATA.sources[0], "https://lm.ikale.io/data/");
  const tmp = makeTempDir();
  try {
    const dir = join(tmp.dir, "dubias");
    const raw = Buffer.from("fake-detector-bytes-v2");
    const sha = createHash("sha256").update(raw).digest("hex");
    const preview = await fetchDubiasManifest({
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      fetchFn: makeBundleFetch(raw) as typeof fetch,
    });
    assert.equal(preview.sha256, sha);
    assert.equal(readLocalDubiasData(dir), undefined);

    // Missing/invalid expectedSha256 is refused.
    await assert.rejects(downloadDubiasData({
      dir,
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: "",
      fetchFn: makeBundleFetch(raw) as typeof fetch,
    }));

    const saved = await downloadDubiasData({
      dir,
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw) as typeof fetch,
      now: () => 1000,
    });
    assert.equal(saved.sha256, sha);
    assert.equal(statSync(join(dir, "shared_detector.bin")).mode & 0o777, 0o600);

    // Trailing slash normalizes cleanly; query/hash URLs are rejected.
    const slashDir = join(tmp.dir, "dubias-slash") + "/";
    const savedSlash = await downloadDubiasData({
      dir: slashDir,
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw) as typeof fetch,
      now: () => 1001,
    });
    assert.equal(savedSlash.sha256, sha);
    await assert.rejects(downloadDubiasData({
      dir: join(tmp.dir, "bad-query"),
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data?x=1/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw) as typeof fetch,
    }));

    // Failed staged validation (including real lmfpd-sdk rejecting garbage bytes) preserves existing data and does NOT retry fallback mirrors!
    const raw2 = Buffer.from("new-corrupt-detector-bytes");
    const sha2 = createHash("sha256").update(raw2).digest("hex");
    let fetchHits = 0;
    const baseFetch = makeBundleFetch(raw2);
    await assert.rejects(downloadDubiasData({
      dir,
      signal: new AbortController().signal,
      sources: ["https://primary.invalid/data/", "https://backup.invalid/data/"],
      expectedSha256: sha2,
      fetchFn: (async (url: string | URL | Request) => {
        if (String(url).startsWith("https://backup.invalid/")) fetchHits += 1;
        return baseFetch(url);
      }) as typeof fetch,
    }));
    assert.equal(fetchHits, 0);
    assert.equal(readLocalDubiasData(dir)?.sha256, sha);

    // TOCTOU-free snapshot creation cleans up only stale non-symlink snapshot dirs.
    const verified = readVerifiedDubiasBytes(dir)!;
    const staleSnap = join(tmp.dir, ".dubias-snap-11111111-1111-1111-1111-111111111111");
    const freshSnap = join(tmp.dir, ".dubias-snap-22222222-2222-2222-2222-222222222222");
    const symSnap = join(tmp.dir, ".dubias-snap-33333333-3333-3333-3333-333333333333");
    const realSymTarget = join(tmp.dir, "keep-sym-target");
    mkdirSync(staleSnap, { mode: 0o700 });
    mkdirSync(freshSnap, { mode: 0o700 });
    mkdirSync(realSymTarget, { mode: 0o700 });
    symlinkSync(realSymTarget, symSnap);
    const oldTime = new Date(10_000);
    utimesSync(staleSnap, oldTime, oldTime);
    const snapNow = 10_000 + 2 * 60 * 60_000;
    utimesSync(freshSnap, new Date(snapNow - 60_000), new Date(snapNow - 60_000));
    const snap = writeTempDubiasSnapshot(verified, snapNow);
    assert.equal(statSync(snap).mode & 0o777, 0o700);
    assert.equal(statSync(join(snap, "shared_detector.bin")).mode & 0o777, 0o600);
    assert.equal(existsSync(staleSnap), false);
    assert.equal(existsSync(freshSnap), true);
    assert.equal(existsSync(symSnap), true);
    assert.equal(existsSync(realSymTarget), true);
    rmSync(snap, { recursive: true, force: true });
    rmSync(freshSnap, { recursive: true, force: true });
    rmSync(symSnap, { force: true });
    rmSync(realSymTarget, { recursive: true, force: true });

    // Symlink directory rejection.
    const realTarget = join(tmp.dir, "real-target");
    const symDir = join(tmp.dir, "sym-dubias");
    mkdirSync(realTarget, { mode: 0o700 });
    symlinkSync(realTarget, symDir);
    assert.equal(readLocalDubiasData(symDir), undefined);
    assert.equal(readLocalDubiasMeta(symDir), undefined);
    await assert.rejects(downloadDubiasData({
      dir: symDir,
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw) as typeof fetch,
    }));

    // Symlinked detector file inside an otherwise regular directory is rejected by both readers.
    const symFileDir = join(tmp.dir, "sym-file-dubias");
    mkdirSync(symFileDir, { mode: 0o700 });
    const outsideDetector = join(tmp.dir, "outside.bin");
    writeFileSync(outsideDetector, raw, { mode: 0o600 });
    writeFileSync(join(symFileDir, "unified_bank.json"), readFileSync(join(dir, "unified_bank.json")), { mode: 0o600 });
    writeFileSync(join(symFileDir, "meta.json"), readFileSync(join(dir, "meta.json")), { mode: 0o600 });
    symlinkSync(outsideDetector, join(symFileDir, "shared_detector.bin"));
    assert.equal(readLocalDubiasData(symFileDir), undefined);
    assert.equal(readLocalDubiasMeta(symFileDir), undefined);

    // Lightweight metadata read prefers unified_bank.json over stale meta.json, borrows fetchedAt only on matching sha256, and skips hashing the detector.
    assert.equal(readLocalDubiasMeta(dir)?.sha256, sha);
    assert.equal(readLocalDubiasMeta(dir)?.fetchedAt, 1000);
    writeFileSync(join(dir, "meta.json"), JSON.stringify({
      builtAt: "1999-01-01T00:00:00.000Z",
      sha256: "0".repeat(64),
      modelCount: 999,
      fetchedAt: 42,
    }), { mode: 0o600 });
    const metaFromBundle = readLocalDubiasMeta(dir);
    assert.equal(metaFromBundle?.sha256, sha);
    assert.equal(metaFromBundle?.builtAt, "2026-12-18T17:45:14.810Z");
    assert.equal(metaFromBundle?.modelCount, 2);
    assert.equal(metaFromBundle?.fetchedAt, undefined);
    rmSync(join(dir, "meta.json"));
    assert.equal(readLocalDubiasMeta(dir)?.sha256, sha);

    // Total compressed budget, non-HTTPS, redirect, SHA mismatch, path traversal.
    await assert.rejects(downloadDubiasData({
      dir: join(tmp.dir, "bad-budget"),
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw, { declaredBytes: 1 }) as typeof fetch,
    }));
    await assert.rejects(downloadDubiasData({
      dir: join(tmp.dir, "bad-http"),
      signal: new AbortController().signal,
      sources: ["http://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw) as typeof fetch,
    }));
    await assert.rejects(downloadDubiasData({
      dir: join(tmp.dir, "bad-redirect"),
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw, { redirected: true }) as typeof fetch,
    }));
    await assert.rejects(downloadDubiasData({
      dir: join(tmp.dir, "bad-part"),
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw, { partName: "../escape.zst" }) as typeof fetch,
    }));

    // Tampered local file invalidates offline read.
    writeFileSync(join(dir, "shared_detector.bin"), "corrupted");
    chmodSync(join(dir, "shared_detector.bin"), 0o600);
    assert.equal(readLocalDubiasData(dir), undefined);
    assert.equal(existsSync(join(dir, "shared_detector.bin")), true);

    // Pre-existing 0755 Dubias dir is tightened to 0700, while writeTempDubiasSnapshot leaves pre-existing parent mode untouched.
    const wideParent = join(tmp.dir, "wide-parent");
    const wideDir = join(wideParent, "dubias");
    mkdirSync(wideParent, { mode: 0o755 });
    chmodSync(wideParent, 0o755);
    await downloadDubiasData({
      dir: wideDir,
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: sha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(raw) as typeof fetch,
      now: () => 1002,
    });
    chmodSync(wideDir, 0o755);
    assert.equal(readLocalDubiasMeta(wideDir)?.sha256, sha);
    assert.equal(statSync(wideDir).mode & 0o777, 0o755);
    assert.equal(readLocalDubiasData(wideDir)?.sha256, sha);
    assert.equal(statSync(wideDir).mode & 0o777, 0o755);
    const verifiedWide = (await readVerifiedDubiasBytesAsync(wideDir))!;
    assert.equal(statSync(wideDir).mode & 0o777, 0o700);
    assert.equal(readVerifiedDubiasBytes(wideDir)?.sha256, sha);
    const wideSnap = writeTempDubiasSnapshot(verifiedWide);
    assert.equal(statSync(wideParent).mode & 0o777, 0o755);
    assert.equal(statSync(wideSnap).mode & 0o777, 0o700);
    rmSync(wideSnap, { recursive: true, force: true });

    // FileAccountStorageBackend.readSnapshot() does not mutate loose file permissions.
    const looseFile = join(tmp.dir, "loose-snapshot.json");
    writeFileSync(looseFile, '{"version":1}', { mode: 0o644 });
    chmodSync(looseFile, 0o644);
    assert.equal(new FileAccountStorageBackend(looseFile).readSnapshot(), '{"version":1}');
    assert.equal(statSync(looseFile).mode & 0o777, 0o644);
  } finally {
    tmp.cleanup();
  }
});

it("keeps ProbeStore immutable baselines, separates inconclusive route runs, enforces caps and ranges", async () => {
  const backend = new InMemoryAccountStorageBackend();
  const store = new ProbeStore(backend);
  const iqParts = { accountKey: "id:abc", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq" as const, scorerVersion: iqScorerVersion("quick") };
  for (let i = 0; i < 25; i += 1) {
    await store.appendRecord(iqParts, {
      kind: "iq", at: 1000 + i, status: "ok", seed: i + 1, level: "quick", generatorId: generatorId("quick"),
      score: i === 0 ? 100 : 50, l1: null, l2: 1, l3: i === 0 ? 1 : 0, errors: 0, calls: 12,
      reasoningMedian: i === 0 ? 500 : 100, reasoningZeroShare: 0, tokensPerSecond: 40,
      verdict: i === 0 ? "trustworthy" : "untrustworthy", drift: [], latencyMs: 10,
      usage: { input: 1, output: 1, cacheRead: 0 },
    });
  }
  const anchor = await store.latestIqAnchor(iqParts);
  assert.equal(anchor.first?.score, 100);
  assert.equal(anchor.last?.score, 50);
  const iqBucket = (await store.readAsync()).buckets[probeBucketId(iqParts)];
  assert.equal(iqBucket.records.length, 20);
  assert.equal(computeIqStats(iqBucket).baselineScore, 100);

  // Monotonic updatedAt when older timestamp arrives later.
  await store.appendRecord(iqParts, {
    ...anchor.last!, at: 500,
  });
  assert.equal((await store.readAsync()).buckets[probeBucketId(iqParts)].updatedAt, 1024);

  // Inconclusive route runs must not inflate validRuns or recentTop1.
  const routeParts = { accountKey: "id:abc", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route" as const, scorerVersion: "lmfpd-sdk@0.4.0:b1" };
  await store.appendRecord(routeParts, {
    kind: "route", at: 2000, status: "ok", validSamples: 1, totalSamples: 3,
    prediction: "gpt-5.6-luna", verdict: "inconclusive", top4: [], latencyMs: 10, usage: { input: 1, output: 1, cacheRead: 0 },
  });
  await store.appendRecord(routeParts, {
    kind: "route", at: 2001, status: "ok", validSamples: 3, totalSamples: 3,
    prediction: "gpt-6.2-sol", probability: 0.95, probabilityStatus: "reference_calibrated", verdict: "match",
    top4: [], latencyMs: 10, usage: { input: 1, output: 1, cacheRead: 0 },
  });
  const rStats = computeRouteStats((await store.readAsync()).buckets[probeBucketId(routeParts)]);
  assert.equal(rStats.totalRuns, 2);
  assert.equal(rStats.validRuns, 1);
  assert.equal(rStats.inconclusiveCount, 1);
  assert.deepEqual(rStats.recentTop1, ["gpt-6.2-sol"]);

  // Range validation rejects corrupted probability > 1.
  backend.value = JSON.stringify({
    version: 1,
    buckets: {
      [probeBucketId(routeParts)]: {
        ...routeParts, updatedAt: 1,
        records: [{ kind: "route", at: 1, status: "ok", validSamples: 3, totalSamples: 3, probability: 1.5, verdict: "match", top4: [], latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0 } }],
      },
    },
  });
  await assert.rejects(store.readAsync(), (err) => err instanceof ProbeStoreCorruptError && /Cannot verify pi-codex-probes\.json/.test(err.message));

  // Uncalibrated route match/mismatch must be rejected.
  backend.value = JSON.stringify({
    version: 1,
    buckets: {
      [probeBucketId(routeParts)]: {
        ...routeParts, updatedAt: 1,
        records: [{
          kind: "route", at: 1, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "gpt-6.2-sol", probability: 0.9, probabilityStatus: "unavailable",
          verdict: "match", top4: [], latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0 },
        }],
      },
    },
  });
  await assert.rejects(store.readAsync(), (err) => err instanceof ProbeStoreCorruptError && /Cannot verify pi-codex-probes\.json/.test(err.message));

  // Array-coerced enum fields must be rejected.
  backend.value = JSON.stringify({
    version: 1,
    buckets: {
      [probeBucketId(routeParts)]: {
        ...routeParts, updatedAt: 1,
        records: [{
          kind: "route", at: 1, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "gpt-6.2-sol", probability: 0.9, probabilityStatus: "reference_calibrated",
          verdict: ["match"], top4: [], latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0 },
        }],
      },
    },
  });
  await assert.rejects(store.readAsync(), (err) => err instanceof ProbeStoreCorruptError && /Cannot verify pi-codex-probes\.json/.test(err.message));

  backend.value = JSON.stringify({
    version: 1,
    buckets: {
      [probeBucketId(iqParts)]: {
        ...iqParts, updatedAt: 1000,
        records: [{
          kind: "iq", at: 1000, status: "ok", seed: 1, level: ["quick"], generatorId: generatorId("quick"),
          score: 94, l1: null, l2: 1, l3: 0.9, errors: 0, calls: 12, reasoningMedian: 400, reasoningZeroShare: 0,
          tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 10, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  });
  await assert.rejects(store.readAsync(), (err) => err instanceof ProbeStoreCorruptError && /Cannot verify pi-codex-probes\.json/.test(err.message));

  // Inconsistent status/verdict/score combinations must be rejected (including invalid IQ baseline).
  const invalidPayloads = [
    {
      ...routeParts, updatedAt: 1,
      records: [{ kind: "route", at: 1, status: "ok", validSamples: 0, totalSamples: 3, verdict: "error", top4: [], latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0 } }],
    },
    {
      ...routeParts, updatedAt: 1,
      records: [{ kind: "route", at: 1, status: "error", validSamples: 0, totalSamples: 3, verdict: "inconclusive", top4: [], latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0 } }],
    },
    {
      ...iqParts, updatedAt: 1,
      records: [{
        kind: "iq", at: 1, status: "ok", seed: 1, level: "quick", generatorId: generatorId("quick"),
        score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 400, reasoningZeroShare: 0,
        tokensPerSecond: 40, verdict: "stopped", drift: [], latencyMs: 10, usage: { input: 1, output: 1, cacheRead: 0 },
      }],
    },
    {
      ...iqParts, updatedAt: 1,
      records: [{
        kind: "iq", at: 1, status: "ok", seed: 1, level: "quick", generatorId: generatorId("quick"),
        score: null, l1: null, l2: null, l3: null, errors: 0, calls: 12, reasoningMedian: null, reasoningZeroShare: null,
        tokensPerSecond: null, verdict: "trustworthy", drift: [], latencyMs: 10, usage: { input: 0, output: 0, cacheRead: 0 },
      }],
    },
    {
      ...iqParts, updatedAt: 1,
      records: [{
        kind: "iq", at: 1, status: "stopped_429", seed: 1, level: "quick", generatorId: generatorId("quick"),
        score: 50, l1: null, l2: 0.5, l3: 0.5, errors: 1, calls: 1, reasoningMedian: null, reasoningZeroShare: null,
        tokensPerSecond: null, verdict: "stopped", drift: [], latencyMs: 10, usage: { input: 0, output: 0, cacheRead: 0 },
      }],
    },
  ];
  for (const badBucket of invalidPayloads) {
    const id = probeBucketId({
      accountKey: badBucket.accountKey, modelId: badBucket.modelId, effectiveEffort: badBucket.effectiveEffort,
      kind: badBucket.kind, scorerVersion: badBucket.scorerVersion,
    });
    backend.value = JSON.stringify({ version: 1, buckets: { [id]: badBucket } });
    await assert.rejects(store.readAsync(), (err) => err instanceof ProbeStoreCorruptError && /Cannot verify pi-codex-probes\.json/.test(err.message));
  }

  // Legacy bucket without explicit baseline migrates its first valid record cleanly.
  backend.value = JSON.stringify({
    version: 1,
    buckets: {
      [probeBucketId(iqParts)]: {
        ...iqParts, updatedAt: 1000,
        records: [{
          kind: "iq", at: 1000, status: "ok", seed: 1, level: "quick", generatorId: generatorId("quick"),
          score: 94, l1: null, l2: 1, l3: 0.9, errors: 0, calls: 12, reasoningMedian: 400, reasoningZeroShare: 0,
          tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 10, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  });
  assert.equal((await store.latestIqAnchor(iqParts)).first?.score, 94);

  // MAX_BUCKETS eviction (100).
  backend.value = undefined;
  for (let i = 0; i < 105; i += 1) {
    await store.appendRecord({ ...routeParts, modelId: `m-${i}` }, {
      kind: "route", at: 100 + i, status: "ok", validSamples: 3, totalSamples: 3,
      verdict: "match", prediction: `m-${i}`, probability: 0.9, probabilityStatus: "reference_calibrated",
      top4: [], latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0 },
    });
  }
  assert.equal(Object.keys((await store.readAsync()).buckets).length, 100);
});

it("enforces SSE, maxRetries=0, effective effort bucketing, confidence bands, truncation, 403/Forbidden, and gradual drift", async () => {
  assert.equal(effectiveThinkingLevel(gpt62Model as any, "minimal"), "low");
  assert.equal(effectiveThinkingLevel(gpt62Model as any, "off"), "default");
  assert.equal(effectiveThinkingLevel({ reasoning: false, thinkingLevelMap: { off: "none" } } as any, "low"), "unset");
  assert.equal(minimumRouteNumbers(292), 161);

  const nums = Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", ");
  let calls = 0;
  let consumptionCalls = 0;
  const route = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "verified-token", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    onConsumption: async (quota) => {
      consumptionCalls += 1;
      assert.equal(quota?.length, 2);
      assert.equal(quota?.[0]?.remaining, 80);
    },
    streamModel: async (_model, context, opts) => {
      calls += 1;
      assert.equal(context.systemPrompt, undefined);
      assert.equal(opts.transport, "sse");
      assert.equal(opts.maxRetries, 0);
      assert.equal(opts.maxTokens, ROUTE_MAX_TOKENS);
      assert.equal(opts.reasoning, "low");
      opts.onResponse?.({
        status: 200,
        headers: { "X-Codex-Primary-Used-Percent": "20", "X-Codex-Primary-Window-Minutes": "300", "X-Codex-Primary-Reset-At": String(Math.floor(Date.now() / 1000) + 3600) },
      });
      opts.onProviderStreamEvent?.({
        type: "codex.rate_limits",
        limit_id: "codex",
        rate_limits: {
          primary: { used_percent: 20, window_minutes: 300, reset_at: Math.floor(Date.now() / 1000) + 3600 },
          secondary: { used_percent: 40, window_minutes: 10080, reset_at: Math.floor(Date.now() / 1000) + 86400 },
        },
      });
      return assistantReply(nums, { stopReason: calls === 1 ? "length" : "stop" });
    },
  });
  assert.equal(calls, 3);
  assert.equal(consumptionCalls, 3);
  assert.equal(route.record.verdict, "match");
  assert.equal(route.record.truncatedSamples, 1);
  assert.equal(route.record.sequence?.modelLike, true);
  assert.equal(route.record.diagnostics?.accepted, 3);

  // Low-confidence top-1 (<0.6) stays inconclusive rather than false mismatch.
  const lowConf = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({ prediction: "gpt-5.6-luna", probability: 0.51 }),
    streamModel: async () => assistantReply(nums),
  });
  assert.equal(lowConf.record.verdict, "inconclusive");

  // Non-caller AbortError (provider internal abort/timeout) must NOT be misclassified as cancelled.
  const providerAbort = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    streamModel: async () => {
      throw new DOMException("upstream timed out", "AbortError");
    },
  });
  assert.equal(providerAbort.record.status, "error");
  assert.equal(providerAbort.record.errorKind, "timeout");

  // Non-caller stopReason:"aborted" maps to error/timeout; HTTP 429 takes priority when both happen.
  const providerStopAborted = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    streamModel: async () => assistantReply("", { stopReason: "aborted" }),
  });
  assert.equal(providerStopAborted.record.status, "error");
  assert.equal(providerStopAborted.record.errorKind, "timeout");

  const abortedAfter429 = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    streamModel: async (_m, _c, opts) => {
      opts.onResponse?.({ status: 429, headers: {} });
      return assistantReply("", { stopReason: "aborted" });
    },
  });
  assert.equal(abortedAfter429.record.status, "stopped_429");
  assert.equal(abortedAfter429.record.errorKind, "http_429");

  // WebSocket-style "Forbidden" without digits and bare "429 Too Many Requests" both stop immediately.
  let forbiddenCalls = 0;
  const forbidden = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    streamModel: async () => {
      forbiddenCalls += 1;
      return assistantReply("", { stopReason: "error", errorMessage: "Forbidden" });
    },
  });
  assert.equal(forbiddenCalls, 1);
  assert.equal(forbidden.record.status, "stopped_403");

  // Unrelated text mentioning "forbidden" does not falsely classify as HTTP 403.
  const policyMsg = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    streamModel: async () => assistantReply("", { stopReason: "error", errorMessage: "tool call forbidden by policy" }),
  });
  assert.equal(policyMsg.record.status, "error");
  assert.equal(policyMsg.record.errorKind, "http_error");

  // Oversized upstream display names are clamped so ProbeStore persistence succeeds.
  const longName = "model-" + "x".repeat(200);
  const clampedRoute = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({
      prediction: gpt62Model.id,
      prediction_name: longName,
      results: [
        { model: gpt62Model.id, display_name: longName, family: "gpt", family_name: "GPT", score: 0.9, probability: 0.95 },
      ],
    }),
    streamModel: async () => assistantReply(nums),
  });
  assert.equal(clampedRoute.record.predictionName?.length, MAX_PROBE_ID_LEN);
  const clampStore = new ProbeStore(new InMemoryAccountStorageBackend());
  await clampStore.appendRecord({
    accountKey: "id:clamp", modelId: gpt62Model.id, effectiveEffort: "low", kind: "route", scorerVersion: clampedRoute.scorerVersion,
  }, clampedRoute.record);

  let bare429Calls = 0;
  const bare429 = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    streamModel: async () => {
      bare429Calls += 1;
      return assistantReply("", { stopReason: "error", errorMessage: "429 Too Many Requests" });
    },
  });
  assert.equal(bare429Calls, 1);
  assert.equal(bare429.record.status, "stopped_429");

  // Network error on sample 1 followed by non-empty replies with too few numbers reports too_few_numbers.
  let routeAttempt = 0;
  const tooFew = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    scorer: fakeScorer({}),
    streamModel: async () => {
      routeAttempt += 1;
      if (routeAttempt === 1) throw new Error("network reset");
      return assistantReply("1, 2, 3");
    },
  });
  assert.equal(tooFew.record.status, "error");
  assert.equal(tooFew.record.errorKind, "too_few_numbers");

  // clampThinkingLevel stub preserves "off" when supported and clamps up when off is null.
  assert.equal(clampThinkingLevel({ reasoning: true, thinkingLevelMap: { off: "none" } }, "off"), "off");
  assert.equal(clampThinkingLevel(gpt62Model as any, "off"), "minimal");

  // Auth error before dispatch must not increment calls/errors; non-caller AbortError maps to timeout.
  const authFail = await runIqProbe({
    modelId: gpt62Model.id,
    effectiveEffort: "low",
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => { throw new ProbeAuthError("changed"); },
    streamModel: async () => assistantReply("unused"),
  });
  assert.equal(authFail.record.calls, 0);
  assert.equal(authFail.record.errors, 0);
  assert.equal(authFail.record.errorKind, "auth_changed");

  const authTimeout = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => { throw new DOMException("lock timed out", "AbortError"); },
    scorer: fakeScorer({}),
    streamModel: async () => assistantReply("unused"),
  });
  assert.equal(authTimeout.record.status, "error");
  assert.equal(authTimeout.record.errorKind, "timeout");

  const verifyUnexpected = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => { throw new Error("unexpected verification failure"); },
    scorer: fakeScorer({}),
    streamModel: async () => assistantReply("unused"),
  });
  assert.equal(verifyUnexpected.record.status, "error");
  assert.equal(verifyUnexpected.record.errorKind, "verify_failed");

  // Keep LMFPD_SDK_VERSION synchronized with package.json and installed lmfpd-sdk.
  const rootPkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const sdkPkg = JSON.parse(readFileSync(join(process.cwd(), "node_modules/lmfpd-sdk/package.json"), "utf8")) as { version: string };
  assert.equal(LMFPD_SDK_VERSION, rootPkg.dependencies["lmfpd-sdk"]);
  assert.equal(LMFPD_SDK_VERSION, sdkPkg.version);

  // Truncated and toolUse replies in IQ are recorded as errors rather than wrong answers.
  const tasks = buildTasks(9, "quick");
  let idx = 0;
  const iqIncomplete = await runIqProbe({
    modelId: gpt62Model.id,
    effectiveEffort: "medium",
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "medium", effectiveEffort: "medium" }),
    seed: 9,
    streamModel: async (_m, _c, opts) => {
      assert.equal(opts.maxTokens, IQ_MAX_TOKENS);
      const task = tasks[idx++];
      if (idx === 1) return assistantReply("partial", { stopReason: "length" });
      if (idx === 2) return assistantReply("", { stopReason: "toolUse" });
      return assistantReply(`ANSWER: ${task.answer}`);
    },
  });
  assert.equal(iqIncomplete.record.errors, 2);

  // Abort right after final iteration returns status cancelled instead of throwing.
  const finalAbort = new AbortController();
  let finalIdx = 0;
  const cancelledAtEnd = await runIqProbe({
    modelId: gpt62Model.id,
    effectiveEffort: "low",
    signal: finalAbort.signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    seed: 9,
    streamModel: async () => {
      const task = tasks[finalIdx++];
      if (finalIdx === tasks.length) finalAbort.abort();
      return assistantReply(`ANSWER: ${task.answer}`);
    },
  });
  assert.equal(cancelledAtEnd.record.status, "cancelled");

  // Gradual drift triggers against immutable baseline even when step drop vs previous is <15.
  let gIdx = 0;
  const gradual = await runIqProbe({
    modelId: gpt62Model.id,
    effectiveEffort: "low",
    signal: new AbortController().signal,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    seed: 9,
    baseline: {
      kind: "iq", at: 1000, status: "ok", seed: 1, level: "quick", generatorId: generatorId("quick"),
      score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 500,
      reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 100,
      usage: { input: 1, output: 1, cacheRead: 0 },
    },
    previousValid: {
      kind: "iq", at: 2000, status: "ok", seed: 2, level: "quick", generatorId: generatorId("quick"),
      score: 88, l1: null, l2: 1, l3: 0.85, errors: 0, calls: 12, reasoningMedian: 250,
      reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 100,
      usage: { input: 1, output: 1, cacheRead: 0 },
    },
    streamModel: async () => {
      const task = tasks[gIdx++];
      // Miss 2 L3 tasks (~81 score, -19 vs baseline 100, only -7 vs previous 88).
      const wrong = gIdx === 2 || gIdx === 3;
      return assistantReply(wrong ? "ANSWER: wrong" : `ANSWER: ${task.answer}`, {
        usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, reasoning: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
    },
  });
  assert.ok(gradual.record.drift.includes("iq-score"));
  assert.ok(gradual.record.drift.includes("iq-reasoning"));
  assert.ok(gradual.driftMessages.some((m) => m.includes("(baseline)")));
});

async function openPanelWithProbes(t: TestContext, options: {
  streamModel?: ProbeStreamCall;
  probeStore?: ProbeStore;
  confirm?: (title: string, msg: string) => Promise<boolean>;
  select?: (title: string, opts: string[]) => Promise<string | undefined>;
  onAfterConfirm?: () => Promise<void> | void;
  scorer?: RouteScorer;
  thinking?: string;
} = {}) {
  const tmp = makeTempDir("pi-codex-probe-dubias-");
  t.after(tmp.cleanup);
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const probes = options.probeStore ?? new ProbeStore(new InMemoryAccountStorageBackend());
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const work = makeOAuthCredential("work");
  const other = makeOAuthCredential("other");
  await store.write({ version: 1, accounts: { work, other } });
  const harness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", work] });
  let currentThinking = options.thinking ?? "low";
  (harness.pi as any).getThinkingLevel = () => currentThinking;
  const streamCalls: number[] = [];
  piCodexExtension(harness.pi as any, {
    store,
    cacheStore: cache,
    probeStore: probes,
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => { throw new Error("unexpected usage fetch"); },
    probe: {
      dubiasDir: join(tmp.dir, "dubias"),
      loadRouteScorer: async () => options.scorer ?? fakeScorer({}),
      streamModel: async (model, context, opts) => {
        streamCalls.push(1);
        return options.streamModel ? options.streamModel(model, context, opts) : assistantReply(
          Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "),
        );
      },
    },
  });
  await harness.emit("session_start");
  harness.ctx.mode = "tui";
  let view: (Component & { dispose(): void }) | undefined;
  harness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    view = factory({ terminal: { rows: 24 }, requestRender: () => {} }, theme, getKeybindings(), (value: unknown) => {
      view?.dispose();
      view = undefined;
      resolve(value);
    });
  });
  harness.ctx.ui.select = options.select ?? (async (_title: string, opts: string[]) => opts[0]);
  (harness.ctx.ui as any).confirm = async (title: string, msg: string) => {
    const ok = options.confirm ? await options.confirm(title, msg) : true;
    if (ok) await options.onAfterConfirm?.();
    return ok;
  };
  let shutdown = false;
  const close = async () => {
    if (shutdown) return;
    shutdown = true;
    await harness.emit("session_shutdown");
    await closed;
  };
  const closed = harness.commands.get("codex")!.handler("", harness.ctx);
  t.after(close);
  await until(() => !!view);
  const text = () => stripVTControlCharacters(view!.render(80).join("\n"));
  const key = (...keys: string[]) => { for (const data of keys) view!.handleInput!(data); };
  return {
    harness, cache, probes, store, streamCalls, text, key, close,
    setThinking: (level: string) => { currentThinking = level; },
    get visible() { return !!view; },
  };
}

it("wires manual Probe into /codex (TUI and RPC), sanitizes ANSI, cancels on drift, and preserves dispatched consumption", async (t) => {
  const panel = await openPanelWithProbes(t, {
    streamModel: async (_m, _c, opts) => {
      assert.equal(opts.apiKey, makeOAuthCredential("work").access);
      return assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "));
    },
  });
  assert.deepEqual([...panel.harness.commands.keys()], ["codex"]);
  assert.match(panel.text(), /P 探测/);
  panel.key(up);
  assert.doesNotMatch(panel.text(), /P 探测/);
  panel.key("\x1b[B");
  const entriesBefore = panel.harness.entries.length;
  const noticesBefore = panel.harness.notifications.length;
  panel.key("p");
  await until(() => panel.visible && panel.text().includes("路由  匹配 · 95% (1/1)"));
  assert.match(panel.text(), /路由已保存/);
  assert.doesNotMatch(panel.text(), /路由 \[匹配\]|gpt-6\.2-sol \(low\)/);
  assert.equal(panel.streamCalls.length, 3);
  assert.equal(panel.harness.entries.length, entriesBefore);
  assert.equal(panel.harness.notifications.length, noticesBefore, "completed probe renders in panel notice without duplicate toast");
  assert.equal((await panel.cache.readAsync()).backoff, undefined);

  // Confirm cancellation sends zero requests.
  let confirmCalls = 0;
  const beforeCancel = panel.streamCalls.length;
  (panel.harness.ctx.ui as any).confirm = async () => { confirmCalls += 1; return false; };
  panel.key("p");
  await until(() => confirmCalls === 1 && panel.visible);
  assert.equal(panel.streamCalls.length, beforeCancel);
  panel.key(esc);
  await panel.close();

  // ANSI escapes in tampered probe store are stripped by formatProbeInline, preferring active scorer version.
  const injected = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v1" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v1", updatedAt: 10,
        records: [{
          kind: "route", at: 10, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "\x1b]52;c;evil\x07gpt-6.2-sol", predictionName: "\x1b[31mgpt-6.2-sol\x1b[0m",
          probability: 0.9, probabilityStatus: "reference_calibrated", verdict: "match",
          top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2", updatedAt: 5,
        records: [{
          kind: "route", at: 5, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "gpt-6.2-sol", predictionName: "gpt-6.2-sol",
          probability: 0.92, probabilityStatus: "reference_calibrated", verdict: "match",
          top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2");
  assert.equal(injected.length, 1);
  assert.doesNotMatch(injected[0], /\x1b|evil|\[旧版\]/);
  assert.match(injected[0], /92%/);

  // Older-only bucket is tagged [旧版] and sanitized; failed run omits prior match ratio.
  const oldOnly = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v1" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v1", updatedAt: 10,
        records: [{
          kind: "route", at: 10, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "\x1b]52;c;evil\x07gpt-6.2-sol", predictionName: "\x1b[31mgpt-6.2-sol\x1b[0m",
          probability: 0.9, probabilityStatus: "reference_calibrated", verdict: "match",
          top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2");
  assert.doesNotMatch(oldOnly[0], /\x1b|evil/);
  assert.match(oldOnly[0], /\[旧版\]$/);

  const stoppedAfterMatch = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2", updatedAt: 20,
        records: [
          {
            kind: "route", at: 10, status: "ok", validSamples: 3, totalSamples: 3,
            prediction: "gpt-6.2-sol", predictionName: "gpt-6.2-sol",
            probability: 0.92, probabilityStatus: "reference_calibrated", verdict: "match",
            top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
          },
          {
            kind: "route", at: 20, status: "stopped_429", validSamples: 0, totalSamples: 3,
            verdict: "stopped", top4: [], latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0 },
          },
        ],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2");
  assert.equal(stoppedAfterMatch[0], "路由  已停止");

  const iqVerdictFormat = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2", updatedAt: 20,
        records: [{
          kind: "route", at: 20, status: "ok", validSamples: 1, totalSamples: 3,
          verdict: "inconclusive", top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2", updatedAt: 20,
        records: [
          {
            kind: "iq", at: 10, status: "ok", seed: 1, level: "quick", generatorId: "1.abc",
            score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 400,
            reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 1,
            usage: { input: 1, output: 1, cacheRead: 0 },
          },
          {
            kind: "iq", at: 20, status: "ok", seed: 2, level: "quick", generatorId: "1.abc",
            score: 75, l1: null, l2: 0.75, l3: 0.5, errors: 4, calls: 12, reasoningMedian: 400,
            reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "inconclusive", drift: [], latencyMs: 1,
            usage: { input: 1, output: 1, cacheRead: 0 },
          },
        ],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2", "iq-v2");
  assert.deepEqual(iqVerdictFormat, ["路由  不确定", "智力  75 (基线 100) · L2 75% · L3 50% · 推理 400 · 不确定"]);

  // Baseline denominator is omitted when the latest IQ run stopped or produced no score.
  const iqNoScore = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2", updatedAt: 30,
        baseline: {
          kind: "iq", at: 10, status: "ok", seed: 1, level: "quick", generatorId: "1.abc",
          score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 400,
          reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 1,
          usage: { input: 1, output: 1, cacheRead: 0 },
        },
        records: [{
          kind: "iq", at: 30, status: "stopped_429", seed: 2, level: "quick", generatorId: "1.abc",
          score: null, l1: null, l2: null, l3: null, errors: 1, calls: 1, reasoningMedian: null,
          reasoningZeroShare: null, tokensPerSecond: null, verdict: "stopped", drift: [], latencyMs: 1,
          usage: { input: 0, output: 0, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", undefined, "iq-v2");
  assert.deepEqual(iqNoScore, ["智力  已停止"]);

  const iqNullScore = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2", updatedAt: 40,
        baseline: {
          kind: "iq", at: 10, status: "ok", seed: 1, level: "quick", generatorId: "1.abc",
          score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 400,
          reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 1,
          usage: { input: 1, output: 1, cacheRead: 0 },
        },
        records: [{
          kind: "iq", at: 40, status: "ok", seed: 3, level: "quick", generatorId: "1.abc",
          score: null, l1: null, l2: null, l3: null, errors: 12, calls: 12, reasoningMedian: null,
          reasoningZeroShare: null, tokensPerSecond: null, verdict: "inconclusive", drift: [], latencyMs: 1,
          usage: { input: 0, output: 0, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", undefined, "iq-v2");
  assert.deepEqual(iqNullScore, ["智力  — · 不确定"]);

  const inconclusiveAfterMatch = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2", updatedAt: 20,
        records: [
          {
            kind: "route", at: 10, status: "ok", validSamples: 3, totalSamples: 3,
            prediction: "gpt-6.2-sol", predictionName: "gpt-6.2-sol",
            probability: 0.92, probabilityStatus: "reference_calibrated", verdict: "match",
            top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
          },
          {
            kind: "route", at: 20, status: "ok", validSamples: 2, totalSamples: 3,
            prediction: "gpt-5.6-luna", predictionName: "gpt-5.6-luna",
            probabilityStatus: "unavailable", verdict: "inconclusive",
            top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
          },
        ],
      },
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v1" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v1", updatedAt: 20,
        records: [{
          kind: "iq", at: 20, status: "stopped_429", seed: 1, level: "quick", generatorId: "1.abc",
          score: null, l1: null, l2: null, l3: null, errors: 1, calls: 1, reasoningMedian: null,
          reasoningZeroShare: null, tokensPerSecond: null, verdict: "stopped", drift: [], latencyMs: 1,
          usage: { input: 0, output: 0, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2", "iq-v2");
  assert.equal(inconclusiveAfterMatch[0], "路由  不确定 · gpt-5.6-luna");
  assert.equal(inconclusiveAfterMatch[1], "智力  已停止 [旧版]");

  // Empty predictionName falls back to prediction instead of rendering a blank label.
  const emptyNameFallback = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2", updatedAt: 20,
        records: [{
          kind: "route", at: 20, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "gpt-6.2-sol", predictionName: "",
          probability: 0.9, probabilityStatus: "reference_calibrated", verdict: "match",
          top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2");
  assert.equal(emptyNameFallback[0], "路由  匹配 · 90% (1/1)");

  // Empty activeRouteScorerVersion marks route results as [无数据].
  const noDataRoute = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2", updatedAt: 20,
        records: [{
          kind: "route", at: 20, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "gpt-6.2-sol", predictionName: "gpt-6.2-sol",
          probability: 0.9, probabilityStatus: "reference_calibrated", verdict: "match",
          top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "");
  assert.equal(noDataRoute[0], "路由  匹配 · 90% (1/1) [无数据]");

  // Perfect IQ matching its baseline omits redundant L2/L3 100% and base N; mismatch still shows predicted model.
  const quietHealthy = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v2", updatedAt: 20,
        records: [{
          kind: "route", at: 20, status: "ok", validSamples: 3, totalSamples: 3,
          prediction: "gpt-5.6-luna", predictionName: "\x1b[31mgpt-5.6-luna\x1b[0m",
          probability: 0.95, probabilityStatus: "reference_calibrated", verdict: "mismatch",
          top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2", updatedAt: 20,
        baseline: {
          kind: "iq", at: 10, status: "ok", seed: 1, level: "quick", generatorId: "1.abc",
          score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 79,
          reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 1,
          usage: { input: 1, output: 1, cacheRead: 0 },
        },
        records: [{
          kind: "iq", at: 20, status: "ok", seed: 2, level: "quick", generatorId: "1.abc",
          score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 79,
          reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 1,
          usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2", "iq-v2");
  assert.deepEqual(quietHealthy, [
    "路由  不匹配 · gpt-5.6-luna 95% (0/1)",
    "智力  100 · 推理 79",
  ]);

  const withL1 = formatProbeInline({
    version: 1,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v2", updatedAt: 20,
        records: [{
          kind: "iq", at: 20, status: "ok", seed: 2, level: "quick", generatorId: "1.abc",
          score: 60, l1: 0.5, l2: 0.75, l3: 0.25, errors: 0, calls: 12, reasoningMedian: 120,
          reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 1,
          usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  }, "id:x", "gpt-6.2-sol", "low", "v2", "iq-v2");
  assert.deepEqual(withL1, ["智力  60 · L1 50% · L2 75% · L3 25% · 推理 120"]);

  // 探测历史 lines reuse the same [无数据] / [旧版] version tags as inline summaries.
  const historySample = {
    version: 1 as const,
    buckets: {
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route", scorerVersion: "v1" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "route" as const, scorerVersion: "v1", updatedAt: 20,
        records: [{
          kind: "route" as const, at: 20, status: "ok" as const, validSamples: 3, totalSamples: 3,
          prediction: "gpt-6.2-sol", predictionName: "gpt-6.2-sol",
          probability: 0.9, probabilityStatus: "reference_calibrated" as const, verdict: "match" as const,
          top4: [], latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
      [probeBucketId({ accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq", scorerVersion: "iq-v1" })]: {
        accountKey: "id:x", modelId: "gpt-6.2-sol", effectiveEffort: "low", kind: "iq" as const, scorerVersion: "iq-v1", updatedAt: 10,
        records: [{
          kind: "iq" as const, at: 10, status: "ok" as const, seed: 1, level: "quick" as const, generatorId: "1.abc",
          score: 90, l1: null, l2: 1, l3: 0.9, errors: 0, calls: 12, reasoningMedian: 400,
          reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy" as const, drift: [], latencyMs: 1,
          usage: { input: 1, output: 1, cacheRead: 0 },
        }],
      },
    },
  };
  const historyNoData = formatHistoryLines("work", "id:x", "gpt-6.2-sol", "low", historySample, "", "iq-v2").join("\n");
  assert.match(historyNoData, /路由（v1） \[无数据\]：/);
  assert.match(historyNoData, /智力（iq-v1） \[旧版\]：/);
});

it("handles RPC corrupt-store warning, thinking/model changes, 429 in full mode, and consumption after switch", async (t) => {
  // Thinking level change during confirm aborts with zero requests.
  const thinkingChanged = await openPanelWithProbes(t, {
    onAfterConfirm: () => thinkingChanged.setThinking("high"),
  });
  thinkingChanged.key("p");
  await until(() => thinkingChanged.visible && thinkingChanged.text().includes("推理档位已变更"));
  assert.equal(thinkingChanged.streamCalls.length, 0);
  thinkingChanged.key(esc);
  await thinkingChanged.close();

  // Corrupt probe store shows explicit warning in TUI and RPC and leaves file untouched.
  const tmp = makeTempDir();
  t.after(tmp.cleanup);
  const probeFile = join(tmp.dir, "pi-codex-probes.json");
  writeFileSync(probeFile, '{"version":1,"buckets":', { mode: 0o600 });
  const corrupt = await openPanelWithProbes(t, {
    probeStore: new ProbeStore(new FileAccountStorageBackend(probeFile)),
  });
  assert.match(corrupt.text(), /探测历史不可用/);
  assert.equal(readFileSync(probeFile, "utf8"), '{"version":1,"buckets":');
  corrupt.key(esc);
  corrupt.harness.ctx.mode = "rpc";
  let rpcTitle = "";
  corrupt.harness.ctx.ui.select = async (title: string) => { rpcTitle = title; return undefined; };
  await corrupt.harness.commands.get("codex")!.handler("", corrupt.harness.ctx);
  assert.match(rpcTitle, /探测历史不可用/);
  await corrupt.close();

  // Full check: route 429 skips IQ and never writes quota backoff.
  const limited = await openPanelWithProbes(t, {
    select: async (_title, opts) => opts.find((o) => o.startsWith("完整探测")),
    streamModel: async (_m, _c, opts) => {
      opts.onResponse?.({ status: 429, headers: { "retry-after": "120" } });
      return assistantReply("", { stopReason: "error", errorMessage: "HTTP 429" });
    },
  });
  limited.key("p");
  await until(() => limited.visible && limited.text().includes("HTTP 429 停止"));
  assert.equal(limited.streamCalls.length, 1);
  assert.equal((await limited.cache.readAsync()).backoff, undefined);
  limited.key(esc);
  await limited.close();

  // Already-dispatched verified request still records consumption on its key if model changes mid-stream.
  const switched = await openPanelWithProbes(t, {
    streamModel: async () => {
      switched.harness.ctx.model = { ...gpt62Model, id: "gpt-6.3-astra" };
      return assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "));
    },
  });
  let consumptionRecorded = false;
  const origRecord = switched.cache.recordConsumption.bind(switched.cache);
  switched.cache.recordConsumption = async (...args) => {
    const out = await origRecord(...args);
    consumptionRecorded = true;
    return out;
  };
  switched.key("p");
  await until(() => switched.streamCalls.length === 1 && consumptionRecorded);
  const workKey = quotaKey(makeOAuthCredential("work"));
  const otherKey = quotaKey(makeOAuthCredential("other"));
  const switchedQuota = await switched.cache.readAsync();
  assert.ok(switchedQuota.accounts[workKey]?.unmeasuredAt);
  assert.equal(switchedQuota.accounts[otherKey], undefined);
  assert.equal(Object.keys((await switched.probes.readAsync()).buckets).length, 0);
  switched.key(esc);
  await switched.close();

  // Full check: cancelling via Esc inside runTask during IQ preserves the route record and notifies the user.
  let fullCalls = 0;
  let routeSavedObserved = false;
  const fullCancel = await openPanelWithProbes(t, {
    select: async (_title, opts) => opts.find((o) => o.startsWith("完整探测")),
    streamModel: async (_m, _c, opts) => {
      fullCalls += 1;
      if (fullCalls === 4) {
        // Trigger runTask's own Esc cancel handler while keeping options.isCurrent() === true.
        fullCancel.key(esc);
        return await new Promise<AssistantMessage>((resolve) => {
          const finish = () => resolve(assistantReply("", { stopReason: "aborted" }));
          if (opts.signal.aborted) finish();
          else opts.signal.addEventListener("abort", finish, { once: true });
        });
      }
      return assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "));
    },
  });
  const origAppend = fullCancel.probes.appendRecord.bind(fullCancel.probes);
  fullCancel.probes.appendRecord = async (...args) => {
    const out = await origAppend(...args);
    if (args[0].kind === "route") routeSavedObserved = true;
    return out;
  };
  const fullNoticesBefore = fullCancel.harness.notifications.length;
  fullCancel.key("p");
  await until(() =>
    routeSavedObserved &&
    fullCancel.visible &&
    fullCancel.text().replace(/\s+/g, "").includes("智力探测已取消（路由记录已保存）。")
  );
  assert.equal(fullCancel.harness.notifications.length, fullNoticesBefore, "partial save cancel renders in panel notice without duplicate toast");
  const fullBuckets = Object.values((await fullCancel.probes.readAsync()).buckets);
  assert.equal(fullCalls, 4);
  assert.equal(fullBuckets.filter((b) => b.kind === "route").length, 1);
  assert.equal(fullBuckets.filter((b) => b.kind === "iq").length, 0);
  fullCancel.key(esc);
  await fullCancel.close();
});

it("handles Dubias download/update confirm flows, up-to-date skip, unavailable-model gating, and mid-stream account switch", async (t) => {
  const tmp = makeTempDir("pi-codex-dubias-flow-");
  t.after(tmp.cleanup);
  const dubiasDir = join(tmp.dir, "dubias");
  const rawV1 = Buffer.from("dubias-v1");
  const shaV1 = createHash("sha256").update(rawV1).digest("hex");
  const rawV2 = Buffer.from("dubias-v2");
  const shaV2 = createHash("sha256").update(rawV2).digest("hex");

  const harness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc" });
  const confirms: string[] = [];
  let confirmAnswer = false;
  (harness.ctx.ui as any).confirm = async (title: string, msg: string) => {
    confirms.push(`${title}\n${msg}`);
    return confirmAnswer;
  };
  let fetchCalls = 0;
  const fetchV1 = makeBundleFetch(rawV1);
  const baseOpts = {
    isCurrent: () => true,
    signal: new AbortController().signal,
    now: () => 5000,
    dubiasDir,
    validateStaged: async () => {},
  };

  // Initial download cancelled: zero fetches and no local files.
  const cancelledInit = await handleDubiasDownload(harness.ctx as any, {
    ...baseOpts,
    updating: false,
    fetchFn: (async (url) => { fetchCalls += 1; return fetchV1(url); }) as typeof fetch,
  });
  assert.equal(cancelledInit.ready, false);
  assert.equal(fetchCalls, 0);
  assert.equal(confirms.length, 1);

  // Update when already on the same SHA-256 skips confirm and chunk download.
  await downloadDubiasData({
    dir: dubiasDir,
    signal: new AbortController().signal,
    sources: ["https://example.invalid/data/"],
    expectedSha256: shaV1,
    validateStaged: async () => {},
    fetchFn: fetchV1 as typeof fetch,
    now: () => 5000,
  });
  confirms.length = 0;
  const chunkHits: string[] = [];
  const upToDate = await handleDubiasDownload(harness.ctx as any, {
    ...baseOpts,
    updating: true,
    localSha256: shaV1,
    fetchFn: (async (url) => {
      if (String(url).includes("/chunks/")) chunkHits.push(String(url));
      return fetchV1(url);
    }) as typeof fetch,
  });
  assert.equal(upToDate.ready, true);
  assert.equal(upToDate.tone, "info");
  assert.match(upToDate.notice ?? "", /已是最新/);
  assert.equal(confirms.length, 0);
  assert.equal(chunkHits.length, 0);

  // Update with a new SHA-256: cancel keeps v1; confirm replaces with v2.
  const fetchV2 = makeBundleFetch(rawV2);
  confirmAnswer = false;
  const declinedUpdate = await handleDubiasDownload(harness.ctx as any, {
    ...baseOpts,
    updating: true,
    localSha256: shaV1,
    fetchFn: fetchV2 as typeof fetch,
  });
  assert.equal(declinedUpdate.ready, true);
  assert.equal(readLocalDubiasData(dubiasDir)?.sha256, shaV1);
  assert.match(confirms[0], new RegExp(shaV2));

  confirmAnswer = true;
  const appliedUpdate = await handleDubiasDownload(harness.ctx as any, {
    ...baseOpts,
    updating: true,
    localSha256: shaV1,
    fetchFn: fetchV2 as typeof fetch,
  });
  assert.equal(appliedUpdate.ready, true);
  assert.equal(appliedUpdate.tone, "info");
  assert.match(appliedUpdate.notice ?? "", /Dubias 参考库已更新/);
  assert.equal(readLocalDubiasData(dubiasDir)?.sha256, shaV2);

  // Hides P 探测 when the current Codex model is outside availableModelIds.
  const workRestricted = { ...makeOAuthCredential("work"), availableModelIds: ["gpt-6.3-astra"] };
  const restrictedStore = new AccountStore(new InMemoryAccountStorageBackend());
  await restrictedStore.write({ version: 1, accounts: { work: workRestricted } });
  const restrictedHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", workRestricted] });
  piCodexExtension(restrictedHarness.pi as any, {
    store: restrictedStore,
    cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => { throw new Error("unexpected usage fetch"); },
  });
  await restrictedHarness.emit("session_start");
  restrictedHarness.ctx.mode = "tui";
  let restrictedView: (Component & { dispose(): void }) | undefined;
  restrictedHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    restrictedView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, theme, getKeybindings(), (value: unknown) => {
      restrictedView?.dispose();
      restrictedView = undefined;
      resolve(value);
    });
  });
  const restrictedClosed = restrictedHarness.commands.get("codex")!.handler("", restrictedHarness.ctx);
  await until(() => !!restrictedView);
  assert.doesNotMatch(stripVTControlCharacters(restrictedView!.render(80).join("\n")), /P 探测/);
  restrictedView!.handleInput!(esc);
  await restrictedHarness.emit("session_shutdown");
  await restrictedClosed;

  // Replacing the stored account mid-stream still records consumption on the dispatched account key and stops before sample 2.
  const other = makeOAuthCredential("other");
  const switched = await openPanelWithProbes(t, {
    streamModel: async () => {
      await switched.store.write({ version: 1, accounts: { work: other, other } });
      return assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "));
    },
  });
  let recordedKey: string | undefined;
  const origRecord = switched.cache.recordConsumption.bind(switched.cache);
  switched.cache.recordConsumption = async (accountKey, ...rest) => {
    recordedKey = accountKey;
    return await origRecord(accountKey, ...rest);
  };
  switched.key("p");
  await until(() => switched.streamCalls.length === 1 && recordedKey !== undefined && switched.text().includes("auth_changed"));
  const workKey = quotaKey(makeOAuthCredential("work"));
  const otherKey = quotaKey(other);
  assert.equal(recordedKey, workKey);
  assert.equal(switched.streamCalls.length, 1);
  const quotaState = await switched.cache.readAsync();
  assert.ok(quotaState.accounts[workKey]?.unmeasuredAt);
  assert.equal(quotaState.accounts[otherKey], undefined);
  // Probe record stays bound to the original verified identity (workKey), not the replaced alias (otherKey).
  const switchedBuckets = Object.values((await switched.probes.readAsync()).buckets);
  assert.equal(switchedBuckets.length, 1);
  assert.equal(switchedBuckets[0]?.accountKey, workKey);
  assert.equal(switchedBuckets[0]?.records[0]?.errorKind, "auth_changed");
  assert.equal(switchedBuckets.some((b) => b.accountKey === otherKey), false);
  switched.key(esc);
  await switched.close();

  // Corrupted local detector shows "Repair Dubias reference data"; transient read error avoids "corrupt" wording;
  // ProbeAuthError inside runTask does not emit duplicate "Task failed:" notifications; stale download returns ready:false.
  const repairDir = join(tmp.dir, "repair-dubias");
  await downloadDubiasData({
    dir: repairDir,
    signal: new AbortController().signal,
    sources: ["https://example.invalid/data/"],
    expectedSha256: shaV1,
    validateStaged: async () => {},
    fetchFn: fetchV1 as typeof fetch,
    now: () => 5000,
  });
  writeFileSync(join(repairDir, "shared_detector.bin"), "corrupted", { mode: 0o600 });
  const menuLabels: string[] = [];
  let confirmText = "";
  const lockedStore = new ProbeStore({
    readAsync: async () => { throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" }); },
    withLockAsync: async () => { throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" }); },
  });
  harness.ctx.ui.select = async (_t: string, opts: string[]) => {
    menuLabels.push(...opts);
    return opts.find((o) => o.startsWith("智力检测"));
  };
  (harness.ctx.ui as any).confirm = async (_t: string, msg: string) => {
    confirmText = msg;
    return false;
  };
  await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: workKey,
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => { throw new ProbeAuthError("changed"); },
    onConsumption: async () => {},
    probeStore: lockedStore,
    now: () => 5000,
    deps: { dubiasDir: repairDir },
  });
  assert.ok(menuLabels.some((label) => label === "更新或修复 Dubias 参考库"));
  assert.match(confirmText, /无法读取 pi-codex-probes\.json/);
  assert.doesNotMatch(confirmText, /已损坏/);

  // Selecting "data" on a corrupt local detector offers pinned repair (no update manifest fetch).
  let repairConfirmTitle = "";
  let repairConfirmMsg = "";
  harness.ctx.ui.select = async (_t: string, opts: string[]) => opts.find((o) => o === "更新或修复 Dubias 参考库");
  (harness.ctx.ui as any).confirm = async (title: string, msg: string) => {
    repairConfirmTitle = title;
    repairConfirmMsg = msg;
    return false;
  };
  await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: workKey,
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => { throw new ProbeAuthError("changed"); },
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: {
      dubiasDir: repairDir,
      fetchFn: (async () => { throw new Error("unexpected fetch"); }) as typeof fetch,
    },
  });
  assert.equal(repairConfirmTitle, "修复 Dubias 参考库？");
  assert.match(repairConfirmMsg, /校验失败/);
  assert.match(repairConfirmMsg, /目录 0700，文件 0600/);
  assert.ok(repairConfirmMsg.includes(repairDir), "confirm text reflects custom dubiasDir");

  // Route menu on a corrupt local detector also triggers pinned repair (not fresh download) and preserves the error tone.
  let routeRepairTitle = "";
  harness.ctx.ui.select = async (_t: string, opts: string[]) => opts.find((o) => o.startsWith("路由指纹"));
  (harness.ctx.ui as any).confirm = async (title: string) => {
    if (title.includes("Dubias")) routeRepairTitle = title;
    return true;
  };
  const routeAfterRepair = await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: workKey,
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: {
      dubiasDir: repairDir,
      fetchFn: (async () => { throw new Error("offline"); }) as typeof fetch,
    },
  });
  assert.equal(routeRepairTitle, "修复 Dubias 参考库？");
  assert.equal(routeAfterRepair?.tone, "error");

  // Route menu rejects a tampered pinned payload during repair and returns an error notice.
  let routeRepairThenRunIdx = 0;
  const routeRepairThenRun = await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: workKey,
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: {
      dubiasDir: repairDir,
      fetchFn: (async (url) => {
        routeRepairThenRunIdx += 1;
        return makeBundleFetch(rawV1, { sha256: PINNED_DUBIAS_DATA.sha256 })(url);
      }) as typeof fetch,
      streamModel: async () => assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", ")),
    },
  });
  assert.ok(routeRepairThenRunIdx > 0);
  // Pinned SHA mismatch rejects the fake payload cleanly and returns an error notice.
  assert.equal(routeRepairThenRun?.tone, "error");

  // Updating when local files disappeared before declining reports ready: false truthfully.
  (harness.ctx.ui as any).confirm = async () => false;
  const vanishedUpdate = await handleDubiasDownload(harness.ctx as any, {
    ...baseOpts,
    dubiasDir: join(tmp.dir, "vanished-dubias"),
    updating: true,
    localSha256: shaV1,
    fetchFn: fetchV2 as typeof fetch,
  });
  assert.equal(vanishedUpdate.ready, false);

  harness.notifications.length = 0;
  harness.ctx.ui.select = async (_t: string, opts: string[]) => opts.find((o) => o.startsWith("智力检测"));
  (harness.ctx.ui as any).confirm = async () => true;
  const authNotice = await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: workKey,
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => { throw new ProbeAuthError("Codex account changed."); },
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: { dubiasDir: repairDir },
  });
  assert.deepEqual(authNotice, { message: "智力探测失败（auth_changed）", tone: "error" });
  assert.equal(harness.notifications.filter((n) => n.message.includes("Task failed")).length, 0);

  let becomeStale = true;
  harness.notifications.length = 0;
  (harness.ctx.ui as any).confirm = async () => true;
  const staleDownload = await handleDubiasDownload(harness.ctx as any, {
    ...baseOpts,
    dubiasDir: join(tmp.dir, "stale-dubias"),
    updating: false,
    isCurrent: () => becomeStale,
    fetchFn: (async (url) => {
      becomeStale = false;
      return await fetchV1(url);
    }) as typeof fetch,
  });
  assert.equal(staleDownload.ready, false);
  assert.equal(staleDownload.notice, undefined);
  assert.equal(harness.notifications.filter((n) => n.message.includes("Task failed")).length, 0);

  // Failed pinned download reports notice once without a duplicate "Task failed" toast.
  harness.notifications.length = 0;
  const failedDownload = await handleDubiasDownload(harness.ctx as any, {
    ...baseOpts,
    dubiasDir: join(tmp.dir, "failed-dubias"),
    updating: false,
    isCurrent: () => true,
    fetchFn: fetchV1 as typeof fetch,
  });
  assert.equal(failedDownload.ready, false);
  assert.equal(failedDownload.tone, "error");
  assert.match(failedDownload.notice ?? "", /SHA-256 mismatch/);
  assert.equal(harness.notifications.filter((n) => n.message.includes("Task failed")).length, 0);

  // Cancelling right after both route and IQ records finish persisting reports that both were saved.
  let fullSavedCalls = 0;
  let iqRecordSaved = false;
  const fullCancelAfterSave = await openPanelWithProbes(t, {
    select: async (_title, opts) => opts.find((o) => o.startsWith("完整探测")),
    streamModel: async () => {
      fullSavedCalls += 1;
      if (fullSavedCalls <= 3) {
        return assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "));
      }
      const task = buildTasks(9, "quick")[fullSavedCalls - 4];
      return assistantReply(task ? `ANSWER: ${task.answer}` : "ANSWER: 0");
    },
  });
  const origAppendAfter = fullCancelAfterSave.probes.appendRecord.bind(fullCancelAfterSave.probes);
  fullCancelAfterSave.probes.appendRecord = async (...args) => {
    const out = await origAppendAfter(...args);
    if (args[0].kind === "iq") {
      iqRecordSaved = true;
      fullCancelAfterSave.key(esc);
    }
    return out;
  };
  const fullAfterSaveNotices = fullCancelAfterSave.harness.notifications.length;
  fullCancelAfterSave.key("p");
  await until(() =>
    iqRecordSaved &&
    fullCancelAfterSave.visible &&
    fullCancelAfterSave.text().replace(/\s+/g, "").includes("探测已取消（路由与智力记录已保存）。")
  );
  assert.equal(fullCancelAfterSave.harness.notifications.length, fullAfterSaveNotices, "no duplicate toast on partial save cancel");
  fullCancelAfterSave.key(esc);
  await fullCancelAfterSave.close();

  // Standalone IQ check cancelled right after saving still reports that the IQ record was persisted.
  let iqOnlySaved = false;
  let iqOnlyIdx = 0;
  const iqCancelAfterSave = await openPanelWithProbes(t, {
    select: async (_title, opts) => opts.find((o) => o.startsWith("智力检测")),
    streamModel: async () => {
      const task = buildTasks(9, "quick")[iqOnlyIdx++];
      return assistantReply(task ? `ANSWER: ${task.answer}` : "ANSWER: 0");
    },
  });
  const origIqAppend = iqCancelAfterSave.probes.appendRecord.bind(iqCancelAfterSave.probes);
  iqCancelAfterSave.probes.appendRecord = async (...args) => {
    const out = await origIqAppend(...args);
    iqOnlySaved = true;
    iqCancelAfterSave.key(esc);
    return out;
  };
  const iqOnlyNotices = iqCancelAfterSave.harness.notifications.length;
  iqCancelAfterSave.key("p");
  await until(() =>
    iqOnlySaved &&
    iqCancelAfterSave.visible &&
    iqCancelAfterSave.text().replace(/\s+/g, "").includes("探测已取消（智力记录已保存）。")
  );
  assert.equal(iqCancelAfterSave.harness.notifications.length, iqOnlyNotices, "no duplicate toast on partial save cancel");
  iqCancelAfterSave.key(esc);
  await iqCancelAfterSave.close();

  // Standalone route check cancelled right after saving also reports that the route record was persisted.
  let routeOnlySaved = false;
  const routeCancelAfterSave = await openPanelWithProbes(t, {
    select: async (_title, opts) => opts.find((o) => o.startsWith("路由指纹")),
    streamModel: async () => assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", ")),
  });
  const origRouteAppend = routeCancelAfterSave.probes.appendRecord.bind(routeCancelAfterSave.probes);
  routeCancelAfterSave.probes.appendRecord = async (...args) => {
    const out = await origRouteAppend(...args);
    routeOnlySaved = true;
    routeCancelAfterSave.key(esc);
    return out;
  };
  const routeOnlyNotices = routeCancelAfterSave.harness.notifications.length;
  routeCancelAfterSave.key("p");
  await until(() =>
    routeOnlySaved &&
    routeCancelAfterSave.visible &&
    routeCancelAfterSave.text().replace(/\s+/g, "").includes("探测已取消（路由记录已保存）。")
  );
  assert.equal(routeCancelAfterSave.harness.notifications.length, routeOnlyNotices, "no duplicate toast on route save cancel");
  routeCancelAfterSave.key(esc);
  await routeCancelAfterSave.close();

  // Transient ELOCKED during confirm check does not suppress latestIqAnchor once the lock clears.
  const transientBackend = new InMemoryAccountStorageBackend();
  const transientStore = new ProbeStore(transientBackend);
  const iqPartsForTransient = {
    accountKey: workKey,
    modelId: gpt62Model.id,
    effectiveEffort: "low",
    kind: "iq" as const,
    scorerVersion: iqScorerVersion("quick"),
  };
  await transientStore.appendRecord(iqPartsForTransient, {
    kind: "iq", at: 1000, status: "ok", seed: 1, level: "quick", generatorId: generatorId("quick"),
    score: 100, l1: null, l2: 1, l3: 1, errors: 0, calls: 12, reasoningMedian: 500,
    reasoningZeroShare: 0, tokensPerSecond: 40, verdict: "trustworthy", drift: [], latencyMs: 10,
    usage: { input: 1, output: 1, cacheRead: 0 },
  });
  let transientReadHits = 0;
  let anchorChecked = false;
  const origTransientRead = transientStore.readAsync.bind(transientStore);
  transientStore.readAsync = async (signal) => {
    transientReadHits += 1;
    if (transientReadHits === 1) {
      throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" });
    }
    return origTransientRead(signal);
  };
  const origLatestAnchor = transientStore.latestIqAnchor.bind(transientStore);
  transientStore.latestIqAnchor = async (...args) => {
    anchorChecked = true;
    return origLatestAnchor(...args);
  };
  let transientConfirmMsg = "";
  harness.ctx.ui.select = async (_t: string, opts: string[]) => opts.find((o) => o.startsWith("智力检测"));
  (harness.ctx.ui as any).confirm = async (_t: string, msg: string) => {
    transientConfirmMsg = msg;
    return true;
  };
  const transientNotice = await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: workKey,
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    onConsumption: async () => {},
    probeStore: transientStore,
    now: () => 5000,
    deps: {
      dubiasDir: repairDir,
      streamModel: async () => assistantReply("ANSWER: wrong"),
    },
  });
  assert.match(transientConfirmMsg, /无法读取 pi-codex-probes\.json/);
  assert.equal(anchorChecked, true);
  assert.match(transientNotice?.message ?? "", /漂移：/);
  assert.equal(transientNotice?.tone, "warning");
});

it("aborts probes on input, before_agent_start, normal-turn 403/429, post-confirm busy state, and escalates full-mode severity", async (t) => {
  // Post-confirm busy session cancels before dispatching any request.
  const tmp = makeTempDir("pi-codex-probe-coord-");
  t.after(tmp.cleanup);
  const harness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc" });
  let busyCalls = 0;
  harness.ctx.ui.select = async (_t: string, opts: string[]) => opts.find((o) => o.startsWith("路由指纹"));
  let idle = true;
  harness.ctx.isIdle = () => idle;
  (harness.ctx.ui as any).confirm = async () => { idle = false; return true; };
  const busyNotice = await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: quotaKey(makeOAuthCredential("work")),
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: {
      dubiasDir: join(tmp.dir, "dubias"),
      loadRouteScorer: async () => fakeScorer({}),
      streamModel: async () => { busyCalls += 1; return assistantReply("1, 2, 3"); },
    },
  });
  assert.equal(busyCalls, 0);
  assert.equal(busyNotice?.tone, "warning");
  assert.match(busyNotice?.message ?? "", /正忙/);

  // Full mode escalates severity from warning (route mismatch) to error (IQ error).
  idle = true;
  harness.ctx.ui.select = async (_t: string, opts: string[]) => opts.find((o) => o.startsWith("完整探测"));
  (harness.ctx.ui as any).confirm = async () => true;
  let verifyCount = 0;
  let seq = 0;
  const escalated = await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: quotaKey(makeOAuthCredential("work")),
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => {
      verifyCount += 1;
      if (verifyCount === 5) throw new ProbeAuthError("Codex account changed.");
      return { apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" };
    },
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: {
      dubiasDir: join(tmp.dir, "dubias"),
      loadRouteScorer: async () => fakeScorer({ prediction: "gpt-5.6-luna", prediction_name: "gpt-5.6-luna", probability: 0.95 }),
      streamModel: async () => {
        seq += 1;
        return assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "));
      },
    },
  });
  assert.equal(seq, 3);
  assert.equal(escalated?.tone, "error");
  assert.match(escalated?.message ?? "", /路由 \[不匹配\]/);
  assert.match(escalated?.message ?? "", /智力探测失败（auth_changed）/);

  // IQ-only run verifies once per task without an extra redundant pre-loop verify.
  let iqVerifyCount = 0;
  let iqTaskIdx = 0;
  const iqTasks = buildTasks(1, "quick");
  harness.ctx.ui.select = async (_t: string, opts: string[]) => opts.find((o) => o.startsWith("智力检测"));
  (harness.ctx.ui as any).confirm = async () => true;
  await runProbeMenu(harness.ctx as any, {
    account: "work",
    key: quotaKey(makeOAuthCredential("work")),
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => {
      iqVerifyCount += 1;
      return { apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" };
    },
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: {
      dubiasDir: join(tmp.dir, "dubias"),
      streamModel: async () => assistantReply(`ANSWER: ${iqTasks[iqTaskIdx++]?.answer ?? "0"}`),
    },
  });
  assert.equal(iqVerifyCount, iqTasks.length);

  // input, thinking_level_select, before_agent_start, and normal-turn 403/429 abort active probes cleanly.
  for (const trigger of ["input", "thinking_level_select", "before_agent_start", "after_provider_response_403", "after_provider_response_429"] as const) {
    let aborted = false;
    let started = false;
    const panel = await openPanelWithProbes(t, {
      streamModel: async (_m, _c, opts) => {
        started = true;
        return await new Promise<AssistantMessage>((resolve) => {
          const finish = () => { aborted = true; resolve(assistantReply("", { stopReason: "aborted" })); };
          if (opts.signal.aborted) finish();
          else opts.signal.addEventListener("abort", finish, { once: true });
        });
      },
    });
    panel.key("p");
    await until(() => started);
    if (trigger === "input") await panel.harness.emit("input", { text: "hi" });
    else if (trigger === "thinking_level_select") await panel.harness.emit("thinking_level_select", { level: "high", previousLevel: "low" });
    else if (trigger === "before_agent_start") await panel.harness.emit("before_agent_start");
    else if (trigger === "after_provider_response_403") await panel.harness.emit("after_provider_response", { status: 403, headers: {} });
    else await panel.harness.emit("after_provider_response", { status: 429, headers: {} });
    await until(() => aborted);
    await until(() => panel.visible);
    panel.key(esc);
    await panel.close();
  }

  // dependencies.agentDir isolates default account, quota, probe, and dubias stores together.
  const iso = makeTempDir("pi-codex-agentdir-");
  t.after(iso.cleanup);
  const work = makeOAuthCredential("work");
  writeFileSync(join(iso.dir, "pi-codex.json"), JSON.stringify({ version: 1, accounts: { work } }), { mode: 0o600 });
  const isoHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", work] });
  let isoStreamHits = 0;
  let releaseShutdown!: () => void;
  const shutdownGate = new Promise<void>((resolve) => { releaseShutdown = resolve; });
  piCodexExtension(isoHarness.pi as any, {
    agentDir: iso.dir,
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => { throw new Error("unexpected usage fetch"); },
    probe: {
      loadRouteScorer: async () => fakeScorer({}),
      streamModel: async () => {
        isoStreamHits += 1;
        await shutdownGate;
        return assistantReply(Array.from({ length: 220 }, (_, i) => String((i % 200) + 1)).join(", "));
      },
    },
  });
  await isoHarness.emit("session_start");
  isoHarness.ctx.mode = "tui";
  let isoView: (Component & { dispose(): void }) | undefined;
  isoHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    isoView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, theme, getKeybindings(), (value: unknown) => {
      isoView?.dispose();
      isoView = undefined;
      resolve(value);
    });
  });
  isoHarness.ctx.ui.select = async (_t: string, opts: string[]) => opts[0];
  (isoHarness.ctx.ui as any).confirm = async () => true;
  const isoClosed = isoHarness.commands.get("codex")!.handler("", isoHarness.ctx);
  await until(() => !!isoView);
  isoView!.handleInput!("p");
  await until(() => isoStreamHits === 1);
  // Shutdown aborts owner.signal while the already-dispatched request finishes; consumption must still be written to iso.dir.
  const shuttingDown = isoHarness.emit("session_shutdown");
  releaseShutdown();
  await shuttingDown;
  await isoClosed;
  const isoQuotaFile = join(iso.dir, "pi-codex-quota.json");
  await until(() => existsSync(isoQuotaFile));
  const isoQuota = JSON.parse(readFileSync(isoQuotaFile, "utf8")) as { accounts: Record<string, { unmeasuredAt?: number }> };
  assert.ok(isoQuota.accounts[quotaKey(work)]?.unmeasuredAt);
  // A probeStore write only reloads probes in the panel, without re-reading quota cache.
  const cacheSpy = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const probeLive = new ProbeStore(new InMemoryAccountStorageBackend());
  let cacheReads = 0;
  const origCacheStatus = cacheSpy.readForStatus.bind(cacheSpy);
  cacheSpy.readForStatus = async (sig) => { cacheReads += 1; return origCacheStatus(sig); };
  const storeForSpy = new AccountStore(new InMemoryAccountStorageBackend());
  await storeForSpy.write({ version: 1, accounts: { work } });
  let probeWatcher: (() => void) | undefined;
  const origWatch = probeLive.watchWrites.bind(probeLive);
  probeLive.watchWrites = (fn) => { probeWatcher = fn; return origWatch(fn); };
  const spyHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", work] });
  (spyHarness.pi as any).getThinkingLevel = () => "low";
  piCodexExtension(spyHarness.pi as any, {
    store: storeForSpy,
    cacheStore: cacheSpy,
    probeStore: probeLive,
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => { throw new Error("unexpected usage fetch"); },
  });
  await spyHarness.emit("session_start");
  spyHarness.ctx.mode = "tui";
  let spyView: (Component & { dispose(): void }) | undefined;
  spyHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    spyView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, theme, getKeybindings(), (value: unknown) => {
      spyView?.dispose();
      spyView = undefined;
      resolve(value);
    });
  });
  const spyClosed = spyHarness.commands.get("codex")!.handler("", spyHarness.ctx);
  await until(() => !!spyView && !!probeWatcher);
  const readsAfterOpen = cacheReads;
  await probeLive.appendRecord({
    accountKey: quotaKey(work), modelId: gpt62Model.id, effectiveEffort: "low", kind: "route", scorerVersion: "v1",
  }, {
    kind: "route", at: 1000, status: "ok", validSamples: 3, totalSamples: 3,
    prediction: gpt62Model.id, predictionName: "gpt-6.2-sol", probability: 0.91, probabilityStatus: "reference_calibrated",
    verdict: "match", top4: [], latencyMs: 10, usage: { input: 1, output: 1, cacheRead: 0 },
  });
  probeWatcher!();
  await until(() => stripVTControlCharacters(spyView!.render(80).join("\n")).includes("路由  匹配 · 91% (1/1)"));
  assert.equal(cacheReads, readsAfterOpen, "probe write must not trigger a quota cache reload");
  spyView!.handleInput!(esc);
  await spyHarness.emit("session_shutdown");
  await spyClosed;

  // Per-call timeout classifies as error/timeout and stops immediately without dispatching later calls.
  let timedOutCalls = 0;
  const timedOut = await runRouteProbe({
    modelId: gpt62Model.id,
    signal: new AbortController().signal,
    timeoutMs: 25,
    scorer: fakeScorer({}),
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    streamModel: async (_m, _c, opts) => {
      timedOutCalls += 1;
      return await new Promise<AssistantMessage>((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    },
  });
  assert.equal(timedOut.record.status, "error");
  assert.equal(timedOut.record.errorKind, "timeout");
  assert.equal(timedOutCalls, 1);

  let iqTimedOutCalls = 0;
  const iqTimedOut = await runIqProbe({
    modelId: gpt62Model.id,
    effectiveEffort: "low",
    signal: new AbortController().signal,
    timeoutMs: 25,
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    streamModel: async (_m, _c, opts) => {
      iqTimedOutCalls += 1;
      return await new Promise<AssistantMessage>((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    },
  });
  assert.equal(iqTimedOut.record.status, "error");
  assert.equal(iqTimedOut.record.errorKind, "timeout");
  assert.equal(iqTimedOutCalls, 1);

  // createTimeoutScope skips arming a timer when callerSignal is already aborted.
  const preAborted = new AbortController();
  preAborted.abort(new DOMException("cancelled", "AbortError"));
  const preScope = createTimeoutScope(preAborted.signal, 10);
  assert.equal(preScope.signal.aborted, true);
  assert.equal(preScope.timedOut(), false);
  await wait(25);
  assert.equal(preScope.timedOut(), false);
  preScope.dispose();

  // readVerifiedDubiasBytesAsync skips parent/lock creation for missing dirs and broken symlinks, and waits for an active .tx lock.
  const lockTmp = makeTempDir("pi-codex-dubias-lock-");
  t.after(lockTmp.cleanup);
  const brokenLink = join(lockTmp.dir, "broken-dubias-link");
  symlinkSync(join(lockTmp.dir, "does-not-exist"), brokenLink);
  assert.equal(await readVerifiedDubiasBytesAsync(brokenLink), undefined);
  assert.equal(existsSync(`${brokenLink}.tx.lock`), false);
  const missingParent = join(lockTmp.dir, "not-created-yet");
  const missingDir = join(missingParent, "pi-codex-dubias");
  assert.equal(await readVerifiedDubiasBytesAsync(missingDir), undefined);
  assert.equal(existsSync(missingParent), false);
  const lockedDir = join(lockTmp.dir, "pi-codex-dubias");
  const lockRaw = Buffer.from("locked-detector-v1");
  const lockSha = createHash("sha256").update(lockRaw).digest("hex");
  await downloadDubiasData({
    dir: lockedDir,
    signal: new AbortController().signal,
    sources: ["https://example.invalid/data/"],
    expectedSha256: lockSha,
    validateStaged: async () => {},
    fetchFn: makeBundleFetch(lockRaw) as typeof fetch,
    now: () => 5000,
  });
  let readerDone = false;
  let releaseTx!: () => void;
  const txHold = withAsyncPathLock(`${lockedDir}.tx`, undefined, async () => {
    await new Promise<void>((resolve) => { releaseTx = resolve; });
  }, { maxDelayMs: 5_000, tightenParent: false });
  await until(() => !!releaseTx);
  const readerPromise = readVerifiedDubiasBytesAsync(lockedDir).then((res) => {
    readerDone = true;
    return res;
  });
  await wait(80);
  assert.equal(readerDone, false, "reader must wait while ${dir}.tx lock is held");
  releaseTx();
  await txHold;
  assert.equal((await readerPromise)?.sha256, lockSha);

  // runProbeMenu re-reads localMeta after select so concurrent corruption offers Repair (not fresh download).
  const staleMetaTmp = makeTempDir("pi-codex-dubias-stale-meta-");
  t.after(staleMetaTmp.cleanup);
  const staleDir = join(staleMetaTmp.dir, "pi-codex-dubias");
  const staleHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc" });
  staleHarness.ctx.ui.select = async (_t: string, opts: string[]) => {
    await downloadDubiasData({
      dir: staleDir,
      signal: new AbortController().signal,
      sources: ["https://example.invalid/data/"],
      expectedSha256: lockSha,
      validateStaged: async () => {},
      fetchFn: makeBundleFetch(lockRaw) as typeof fetch,
      now: () => 5000,
    });
    writeFileSync(join(staleDir, "shared_detector.bin"), "corrupted", { mode: 0o600 });
    return opts.find((o) => o.startsWith("路由指纹"));
  };
  let staleRepairTitle = "";
  (staleHarness.ctx.ui as any).confirm = async (title: string) => {
    staleRepairTitle = title;
    return false;
  };
  await runProbeMenu(staleHarness.ctx as any, {
    account: "work",
    key: quotaKey(makeOAuthCredential("work")),
    getThinkingLevel: () => "low",
    signal: new AbortController().signal,
    isCurrent: () => true,
    syncAuth: async () => {},
    verifyBeforeRequest: async () => ({ apiKey: "t", model: gpt62Model as any, thinkingLevel: "low", effectiveEffort: "low" }),
    onConsumption: async () => {},
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    now: () => 5000,
    deps: { dubiasDir: staleDir },
  });
  assert.equal(staleRepairTitle, "修复 Dubias 参考库？");

  // Panel renders fail-closed fallback notices with error tone (not warning),
  // and live-updates [无数据] -> current when pi-codex-dubias/ is populated while open.
  const dubiasWatchTmp = makeTempDir("pi-codex-dubias-watch-");
  t.after(dubiasWatchTmp.cleanup);
  const watchWork = makeOAuthCredential("work");
  const watchRaw = Buffer.from("watch-detector-v1");
  const watchSha = createHash("sha256").update(watchRaw).digest("hex");
  writeFileSync(join(dubiasWatchTmp.dir, "pi-codex.json"), JSON.stringify({ version: 1, accounts: { work: watchWork } }), { mode: 0o600 });
  const watchProbes = new ProbeStore(new FileAccountStorageBackend(join(dubiasWatchTmp.dir, "pi-codex-probes.json")));
  await watchProbes.appendRecord({
    accountKey: quotaKey(watchWork), modelId: gpt62Model.id, effectiveEffort: "low", kind: "route",
    scorerVersion: "lmfpd-sdk@0.4.0:2026-12-18T17:45:14.810Z",
  }, {
    kind: "route", at: 1000, status: "ok", validSamples: 3, totalSamples: 3,
    prediction: gpt62Model.id, predictionName: "gpt-6.2-sol", probability: 0.91, probabilityStatus: "reference_calibrated",
    verdict: "match", top4: [], latencyMs: 10, usage: { input: 1, output: 1, cacheRead: 0 },
  });
  const toneTheme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
  const watchHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", watchWork] });
  (watchHarness.pi as any).getThinkingLevel = () => "low";
  piCodexExtension(watchHarness.pi as any, {
    agentDir: dubiasWatchTmp.dir,
    probeStore: watchProbes,
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => { throw new Error("unexpected usage fetch"); },
  });
  await watchHarness.emit("session_start");
  watchHarness.ctx.mode = "tui";
  let watchView: (Component & { dispose(): void }) | undefined;
  watchHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    watchView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, toneTheme, getKeybindings(), (value: unknown) => {
      watchView?.dispose();
      watchView = undefined;
      resolve(value);
    });
  });
  const watchClosed = watchHarness.commands.get("codex")!.handler("", watchHarness.ctx);
  await until(() => !!watchView);
  assert.match(watchView!.render(90).join("\n"), /\[无数据\]/);
  await downloadDubiasData({
    dir: join(dubiasWatchTmp.dir, "pi-codex-dubias"),
    signal: new AbortController().signal,
    sources: ["https://example.invalid/data/"],
    expectedSha256: watchSha,
    validateStaged: async () => {},
    fetchFn: makeBundleFetch(watchRaw) as typeof fetch,
    now: () => 5000,
  });
  await until(() => !watchView!.render(90).join("\n").includes("[无数据]"));
  watchView!.handleInput!(esc);
  await watchHarness.emit("session_shutdown");
  await watchClosed;

  const failClosedHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", watchWork] });
  const failStore = new AccountStore(new InMemoryAccountStorageBackend());
  piCodexExtension(failClosedHarness.pi as any, {
    store: failStore,
    cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => { throw new Error("unexpected usage fetch"); },
  });
  await failClosedHarness.emit("session_start");
  failClosedHarness.ctx.mode = "tui";
  let failView: (Component & { dispose(): void }) | undefined;
  failClosedHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    failView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, toneTheme, getKeybindings(), (value: unknown) => {
      failView?.dispose();
      failView = undefined;
      resolve(value);
    });
  });
  const failClosedPromise = failClosedHarness.commands.get("codex")!.handler("", failClosedHarness.ctx);
  await until(() => !!failView);
  assert.match(failView!.render(90).join("\n"), /<error>已保存的登录态已变更或不可用，请通过 \/codex 重新选择。<\/error>/);
  failView!.handleInput!(esc);
  await failClosedHarness.emit("session_shutdown");
  await failClosedPromise;

  // Panel refresh errors render with error tone whether thrown or returned by panelRefresh.
  const errRefreshHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", watchWork] });
  const errStore = new AccountStore(new InMemoryAccountStorageBackend());
  await errStore.write({ version: 1, accounts: { work: watchWork } });
  const errCache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  piCodexExtension(errRefreshHarness.pi as any, {
    store: errStore,
    cacheStore: errCache,
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => new Response("server down", { status: 500 }),
  });
  await errRefreshHarness.emit("session_start");
  errRefreshHarness.ctx.mode = "tui";
  let errView: (Component & { dispose(): void }) | undefined;
  errRefreshHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    errView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, toneTheme, getKeybindings(), (value: unknown) => {
      errView?.dispose();
      errView = undefined;
      resolve(value);
    });
  });
  const errPromise = errRefreshHarness.commands.get("codex")!.handler("", errRefreshHarness.ctx);
  await until(() => !!errView);
  errView!.handleInput!("r");
  await until(() => errView!.render(90).join("\n").includes("<error>work："));
  errView!.handleInput!(esc);
  await errRefreshHarness.emit("session_shutdown");
  await errPromise;

  // Batch refresh marks failed rows with error tone on both the row issue and the summary line.
  const batchErrHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", watchWork] });
  const batchOther = makeOAuthCredential("other");
  const batchStore = new AccountStore(new InMemoryAccountStorageBackend());
  await batchStore.write({ version: 1, accounts: { other: batchOther, work: watchWork } });
  piCodexExtension(batchErrHarness.pi as any, {
    store: batchStore,
    cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => new Response("server down", { status: 500 }),
  });
  await batchErrHarness.emit("session_start");
  batchErrHarness.ctx.mode = "tui";
  let batchView: (Component & { dispose(): void }) | undefined;
  batchErrHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    batchView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, toneTheme, getKeybindings(), (value: unknown) => {
      batchView?.dispose();
      batchView = undefined;
      resolve(value);
    });
  });
  const batchPromise = batchErrHarness.commands.get("codex")!.handler("", batchErrHarness.ctx);
  await until(() => !!batchView);
  batchView!.handleInput!("\x1b[B");
  batchView!.handleInput!("\x1b[B");
  batchView!.handleInput!("\r");
  await until(() => batchView!.render(90).join("\n").includes("跳过或失败"));
  batchView!.handleInput!(up);
  batchView!.handleInput!(up);
  await until(() => batchView!.render(90).join("\n").includes("<error>Codex usage endpoint returned 500.</error>"));
  batchView!.handleInput!(esc);
  await batchErrHarness.emit("session_shutdown");
  await batchPromise;

  // Usage refresh still succeeds if the active model changes while readLogin is awaiting.
  const switchModelHarness = createMockPiHarness({ initialModel: gpt62Model, mode: "rpc", selection: ["work", watchWork] });
  const switchStore = new AccountStore(new InMemoryAccountStorageBackend());
  await switchStore.write({ version: 1, accounts: { work: watchWork } });
  const origSwitchRead = switchStore.readAsync.bind(switchStore);
  let switchModelReadHits = 0;
  switchStore.readAsync = async (sig) => {
    switchModelReadHits += 1;
    const result = await origSwitchRead(sig);
    if (switchModelReadHits === 3) {
      switchModelHarness.ctx.model = { ...gpt62Model, id: "gpt-6.3-astra" };
    }
    return result;
  };
  let usageHits = 0;
  piCodexExtension(switchModelHarness.pi as any, {
    store: switchStore,
    cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
    probeStore: new ProbeStore(new InMemoryAccountStorageBackend()),
    provider: createMockCodexAdapter(),
    delay: async () => {},
    fetchFn: async () => {
      usageHits += 1;
      return new Response(JSON.stringify({
        rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await switchModelHarness.emit("session_start");
  switchModelHarness.ctx.mode = "tui";
  let switchView: (Component & { dispose(): void }) | undefined;
  switchModelHarness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    switchView = factory({ terminal: { rows: 24 }, requestRender: () => {} }, toneTheme, getKeybindings(), (value: unknown) => {
      switchView?.dispose();
      switchView = undefined;
      resolve(value);
    });
  });
  const switchPromise = switchModelHarness.commands.get("codex")!.handler("", switchModelHarness.ctx);
  await until(() => !!switchView);
  switchView!.handleInput!("r");
  await until(() => usageHits === 1);
  assert.doesNotMatch(switchView!.render(90).join("\n"), /Codex model changed/);
  switchView!.handleInput!(esc);
  await switchModelHarness.emit("session_shutdown");
  await switchPromise;
});
