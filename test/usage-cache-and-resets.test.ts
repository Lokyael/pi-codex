import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import piCodexExtension from "../src/index.ts";
import { AccountStore } from "../src/accounts/store.ts";
import {
  consumeCodexResetCredit,
  listCodexResetCredits,
  normalizeCodexResetCreditsPayload,
  verifyCodexResetAuth,
} from "../src/quota/reset.ts";
import {
  buildCodexRequestAuth,
  CodexHttpError,
  CODEX_USAGE_URL,
  fetchCodexJson,
  MAX_SUCCESS_BODY_BYTES,
  normalizeCodexBackendPayload,
  parseRetryAfterMs,
  quotaKey,
} from "../src/quota/client.ts";
import { errorMessage } from "../src/shared/values.ts";
import { statusline } from "../src/ui/statusline.ts";
import { FileAccountStorageBackend } from "../src/shared/storage.ts";
import { CHECK_ALL_DELAY_MAX_MS, CHECK_ALL_DELAY_MIN_MS, CodexUsageController } from "../src/quota/refresh.ts";
import {
  ACTIVE_CACHE_TTL_MS,
  INACTIVE_CACHE_TTL_MS,
  isActiveBackoff,
  MANUAL_COOLDOWN_MS,
  PASSIVE_DAILY_LIMIT,
  RATE_LIMIT_BACKOFF_STEPS_MS,
  SERVER_ERROR_BACKOFF_STEPS_MS,
  USAGE_CACHE_FILE,
  UsageCacheStore,
} from "../src/quota/store.ts";
import {
  createMockCodexAdapter,
  createMockPiHarness,
  makeCodexUsagePayload,
  makeJsonResponse,
  makeJwtAccessToken,
  makeOAuthCredential,
  makeTempDir,
  codexModel as model,
  InMemoryAccountStorageBackend,
} from "./test-helpers.ts";

describe("Usage cache and resets", () => {
  it("normalizes windows once and never estimates invalid or duplicate observations", async () => {
    const now = 1_800_000_000_000;
    const reset_at = now / 1000 + 1;
    const rate_limit = { primary_window: { used_percent: 25, reset_at }, secondary_window: { used_percent: -1, reset_at } };
    const report = normalizeCodexBackendPayload({ rate_limit, additional_rate_limits: [
      { metered_feature: "extra", rate_limit }, { metered_feature: "extra", rate_limit },
    ] }, now);
    assert.deepEqual(report.windows.map((w) => w.remaining), [75, null, null, null]);
    assert.ok(report.windows.every((w) => w.resetsAt === now + 1000));
    const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
    const saved = await store.recordSuccess({ accountKey: "work", report, fetchedAt: now - 1 });
    assert.ok(saved.accounts.work.windows.every((w) => w.remaining === null));
  });

  it("refuses malformed cache entries without discarding the shared budget", async () => {
    const backend = new InMemoryAccountStorageBackend();
    const store = new UsageCacheStore(backend);
    const base = { version: 1, accounts: {}, passiveTimestamps: [100] };
    for (const invalid of [
      { activity: { work: { quota: {} } } }, { attempts: { work: null } }, { request: { until: 1 } },
      { backoff: {} }, { nextPassiveNotBefore: "bad" }, { passiveTimestamps: [null] }, { version: 0 },
    ]) {
      const raw = JSON.stringify({ ...base, ...invalid });
      backend.value = raw;
      await assert.rejects(store.recordConsumption("work"), /Quota requests are disabled/);
      assert.equal(backend.value, raw);
    }
    backend.value = JSON.stringify(base);
    await assert.rejects(store.updateAsync((data) => ({ ...data, passiveTimestamps: [NaN] })), /Invalid quota cache/);
    assert.deepEqual((await store.readAsync()).passiveTimestamps, [100]);
  });

  it("preserves a concurrent 429/403 backoff when saving a successful GET", async (t) => {
    const tmp = makeTempDir();
    t.after(tmp.cleanup);
    const cachePath = join(tmp.dir, USAGE_CACHE_FILE);

    const storeA = new UsageCacheStore(new FileAccountStorageBackend(cachePath));
    const storeB = new UsageCacheStore(new FileAccountStorageBackend(cachePath));

    const tStart = 1_000_000;
    const t429 = 1_000_500;
    const t200 = 1_001_000;

    await storeB.recordFailure({
      error: new CodexHttpError("429 Too Many Requests", { kind: "rate_limit", retryAfterMs: 600_000 }),
      now: t429,
    });

    const report = normalizeCodexBackendPayload(makeCodexUsagePayload(), tStart);
    const merged = await storeA.recordSuccess({ accountKey: "codex6", report, fetchedAt: t200 });

    assert.ok(merged.accounts.codex6, "200 OK report should still be saved");
    assert.ok(merged.backoff, "429 backoff MUST NOT be cleared by concurrent 200 OK");
    assert.equal(merged.backoff?.kind, "rate_limit");
    assert.equal(merged.backoff?.until, t429 + 600_000);
  });

  it("cancels passive refresh during 1.5-4.5s natural pause without burning cooldown or 24h cap, and skips if refreshed during pause", async () => {
    let now = 10_000_000;
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    await cacheStore.recordConsumption("codex6");
    let fetchCount = 0;
    let pauseGate!: () => void;
    let pauseStarted!: () => void;
    let lastPauseMs = 0;

    const controller = new CodexUsageController(cacheStore, {
      now: () => now,
      random: () => 0.5,
      delay: (ms, signal) => {
        lastPauseMs = ms;
        pauseStarted();
        return new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          pauseGate = resolve;
        });
      },
      fetchFn: async () => {
        fetchCount += 1;
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });

    const auth = buildCodexRequestAuth(makeJwtAccessToken("acc-1"), "acc-1");

    const cancelCtrl = new AbortController();
    const p1Started = new Promise<void>((r) => {
      pauseStarted = r;
    });
    const p1 = controller.runPassiveRefresh({
      accountKey: "codex6",
      signal: cancelCtrl.signal,
      isStillCurrent: () => true,
      resolveAuth: async () => auth,
    });
    await p1Started;
    assert.ok(lastPauseMs >= 1_500 && lastPauseMs <= 4_500, `Natural pause ${lastPauseMs}ms must be 1.5-4.5s`);
    cancelCtrl.abort();
    assert.equal(await p1, "cancelled");
    assert.equal(fetchCount, 0);
    const cacheAfterCancel = await cacheStore.readAsync();
    assert.equal(cacheAfterCancel.passiveTimestamps.length, 0);
    assert.equal(cacheAfterCancel.nextPassiveNotBefore, undefined);

    const p2Started = new Promise<void>((r) => {
      pauseStarted = r;
    });
    const p2 = controller.runPassiveRefresh({
      accountKey: "codex6",
      signal: new AbortController().signal,
      isStillCurrent: () => true,
      resolveAuth: async () => auth,
    });
    await p2Started;
    await cacheStore.recordSuccess({
      accountKey: "codex6",
      report: normalizeCodexBackendPayload(makeCodexUsagePayload(), now),
      fetchedAt: now,
    });
    pauseGate();
    assert.equal(await p2, "skipped");
    assert.equal(fetchCount, 0);
  });

  it("enforces rolling 24h passive cap of 30 across processes", async () => {
    const now = 50_000_000;
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    await cacheStore.updateAsync((data) => ({
      ...data,
      activity: { codex6: {} },
      passiveTimestamps: Array.from({ length: PASSIVE_DAILY_LIMIT }, (_, idx) => now - (idx + 1) * 1_000),
    }));

    let fetchCount = 0;
    const controller = new CodexUsageController(cacheStore, {
      now: () => now,
      delay: async () => {},
      fetchFn: async () => {
        fetchCount += 1;
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });

    const outcome = await controller.runPassiveRefresh({
      accountKey: "codex6",
      signal: new AbortController().signal,
      isStillCurrent: () => true,
      resolveAuth: async () => buildCodexRequestAuth(makeJwtAccessToken("acc-1"), "acc-1"),
    });

    assert.equal(outcome, "skipped");
    assert.equal(fetchCount, 0);
  });

  it("isolates inFlight cancellation so aborting passive refresh NEVER aborts a joined manual refresh", async () => {
    const now = 60_000_000;
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    let fetchCalls = 0;
    let fetchAborted = false;
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((r) => {
      markFetchStarted = r;
    });

    const controller = new CodexUsageController(cacheStore, {
      now: () => now,
      delay: async () => {},
      fetchFn: async (_url, init) => {
        fetchCalls += 1;
        markFetchStarted();
        init?.signal?.addEventListener("abort", () => {
          fetchAborted = true;
        });
        await new Promise<void>((r) => {
          releaseFetch = r;
        });
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });

    const auth = buildCodexRequestAuth(makeJwtAccessToken("acc-1"), "acc-1");
    const passiveAbort = new AbortController();
    const manualAbort = new AbortController();

    await cacheStore.recordConsumption("codex6");
    const passivePromise = controller.executeInFlight("codex6", "passive", passiveAbort.signal, auth);
    await fetchStarted;

    const manualPromise = controller.executeInFlight("codex6", "manual", manualAbort.signal, auth);
    assert.equal(fetchCalls, 1, "Manual refresh should reuse inFlight request");

    passiveAbort.abort();
    await assert.rejects(() => passivePromise, /aborted/i);
    assert.equal(fetchAborted, false, "Aborting passive waiter must NOT abort shared fetch with manual waiter");

    releaseFetch();
    const report = await manualPromise;
    assert.deepEqual(report.windows.map((w) => w.remaining), [82, 64]);
  });

  it("cancels a shared request synchronously when its last waiter leaves before dispatch", async (t) => {
    const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
    const fetchFn = t.mock.fn(async () => makeJsonResponse(makeCodexUsagePayload()));
    const usage = new CodexUsageController(cache, { fetchFn });
    const auth = buildCodexRequestAuth(makeJwtAccessToken("work"), "work");
    const first = new AbortController(), last = new AbortController();
    const pending = [first, last].map(({ signal }) => usage.executeInFlight("work", "manual", signal, auth));
    first.abort();
    assert.equal(usage.hasInFlight("work"), true);
    last.abort();
    assert.equal(usage.hasInFlight("work"), false);
    await Promise.all(pending.map((p) => assert.rejects(p, { name: "AbortError" })));
    assert.equal((await cache.readAsync()).attempts, undefined);
    assert.equal(fetchFn.mock.callCount(), 0);
  });

  it("enforces 60s per-account manual refresh hard cooldown", async () => {
    let now = 70_000_000;
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    let fetchCount = 0;
    const controller = new CodexUsageController(cacheStore, {
      now: () => now,
      fetchFn: async () => {
        fetchCount += 1;
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });
    const auth = buildCodexRequestAuth(makeJwtAccessToken("acc-1"), "acc-1");

    const r1 = await controller.manualRefresh({
      accountKey: "codex6",
      signal: new AbortController().signal,
      resolveAuth: async () => auth,
    });
    assert.equal(r1.status, "live");
    assert.equal(fetchCount, 1);

    now += 30_000;
    const r2 = await controller.manualRefresh({
      accountKey: "codex6",
      signal: new AbortController().signal,
      resolveAuth: async () => auth,
    });
    assert.equal(r2.status, "cooldown");
    assert.equal(r2.remainingMs, MANUAL_COOLDOWN_MS - 30_000);
    assert.equal(fetchCount, 1);

    now += 31_000;
    const r3 = await controller.manualRefresh({
      accountKey: "codex6",
      signal: new AbortController().signal,
      resolveAuth: async () => auth,
    });
    assert.equal(r3.status, "live");
    assert.equal(fetchCount, 2);
  });

  it("applies global exponential backoff for 429/403 (Retry-After & 15->30->60->120m) and 5xx (5->15->30m)", async () => {
    let now = 80_000_000;
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());

    // 429 with Retry-After seconds
    const c1 = await cacheStore.recordFailure({
      error: new CodexHttpError("429", {
        kind: "rate_limit",
        retryAfterMs: parseRetryAfterMs("90", now),
      }),
      now,
      random: () => 0,
    });
    assert.equal(c1.backoff?.until, now + 90_000);

    // Next 429 without Retry-After escalates to level 1 (30m)
    now += 100_000;
    const c2 = await cacheStore.recordFailure({
      error: new CodexHttpError("429", { kind: "rate_limit" }),
      now,
      random: () => 0,
    });
    assert.equal(c2.backoff?.level, 1);
    assert.equal(c2.backoff?.until, now + RATE_LIMIT_BACKOFF_STEPS_MS[1]);

    // 5xx while 429 backoff is active must NOT downgrade 429 backoff
    const c3 = await cacheStore.recordFailure({
      error: new CodexHttpError("502", { kind: "server_error" }),
      now: now + 1_000,
    });
    assert.equal(c3.backoff?.kind, "rate_limit");
    assert.equal(c3.backoff?.until, c2.backoff?.until);

    // Separate store for 5xx ladder: 5m -> 15m -> 30m
    const sStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    let t = 90_000_000;
    for (let i = 0; i < SERVER_ERROR_BACKOFF_STEPS_MS.length; i += 1) {
      const updated = await sStore.recordFailure({
        error: new CodexHttpError("503", { kind: "server_error" }),
        now: t,
      });
      assert.equal(updated.backoff?.until, t + SERVER_ERROR_BACKOFF_STEPS_MS[i]!);
      t += SERVER_ERROR_BACKOFF_STEPS_MS[i]! + 1_000;
    }
    assert.ok(isActiveBackoff(await sStore.readAsync(), t - 2_000));
  });

  it("refreshes serially, skips fresh and expired accounts and stops on 429", async () => {
    const now = 100_000_000;
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());

    // Pre-seed acc-cached as fresh inactive cache (within 15m TTL)
    await cacheStore.recordSuccess({
      accountKey: "acc-cached",
      report: normalizeCodexBackendPayload(makeCodexUsagePayload(), now - 5 * 60_000),
      fetchedAt: now - 5 * 60_000,
    });

    const delays: number[] = [];
    const fetchedTokens: string[] = [];
    let currentConcurrency = 0;
    let maxConcurrency = 0;

    const controller = new CodexUsageController(cacheStore, {
      now: () => now,
      random: () => 0.5, // triangular midpoint = 6500ms
      delay: async (ms) => {
        delays.push(ms);
      },
      fetchFn: async (_url, init) => {
        currentConcurrency += 1;
        maxConcurrency = Math.max(maxConcurrency, currentConcurrency);
        const headers = init?.headers as Record<string, string>;
        assert.equal(
          Object.keys(headers).some((k) => k.toLowerCase() === "user-agent"),
          false,
          "Must NEVER send custom User-Agent header",
        );
        const accountIdHeader = headers["chatgpt-account-id"] ?? "";
        fetchedTokens.push(accountIdHeader);
        await new Promise((r) => setTimeout(r, 5));
        currentConcurrency -= 1;

        if (accountIdHeader === "acc-429") {
          return makeJsonResponse({ error: "rate limited" }, { status: 429, statusText: "Too Many Requests" });
        }
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });

    const names = ["acc-live1", "acc-cached", "acc-expired", "acc-429", "acc-after429"];
    const results = await controller.checkAllAccounts(names.map((name) => ({
      accountKey: name, label: name, isActive: name === "acc-live1",
      resolveAuth: async () => {
        if (name === "acc-cached" || name === "acc-after429") assert.fail(`Unexpected auth for ${name}`);
        if (name === "acc-expired") return { status: "expired", message: "Token expired" };
        return { status: "ready", auth: buildCodexRequestAuth(makeJwtAccessToken(name), name) };
      },
    })), new AbortController().signal);

    assert.equal(maxConcurrency, 1);
    assert.deepEqual(fetchedTokens, ["acc-live1", "acc-429"]);
    assert.equal(delays.length, 1, "Delay must be inserted ONLY between consecutive network requests");
    assert.ok(delays[0]! >= CHECK_ALL_DELAY_MIN_MS && delays[0]! <= CHECK_ALL_DELAY_MAX_MS);

    assert.deepEqual(results.map((r) => r.status), ["live", "cached", "expired", "error", "skipped"]);
    assert.match(results[2].message!, /Token expired/);
    assert.match(results[3].message!, /429/);
    assert.match(results[4].message!, /Rate limited/);
    assert.equal(ACTIVE_CACHE_TTL_MS, 10 * 60_000);
    assert.equal(INACTIVE_CACHE_TTL_MS, 15 * 60_000);
  });

  it("strips terminal control sequences and unfinished titles from quota errors", () => {
    assert.equal(errorMessage("\x1b[31mretry\x1b[0m\r\nnow\x1b]0;hidden"), "retry now");
    assert.equal(errorMessage("a\x9d0;hidden\x07b\x9b31"), "ab");
  });

  it("requires JWT identity and redacts secrets before truncating quota errors", async () => {
    assert.throws(() => buildCodexRequestAuth("opaque", "acct"), /valid account ID/);
    const access = makeJwtAccessToken("acct");
    const secret = "private.".repeat(100);
    const auth = buildCodexRequestAuth(access, "acct", [secret]);
    const signal = new AbortController().signal;
    for (const fetchFn of [
      async () => { throw new Error(`${secret} ${access}`); },
      async () => makeJsonResponse({ api_key: "hidden", detail: secret }, { status: 400 }),
      async () => makeJsonResponse(`invalid ${secret}`),
    ]) {
      await assert.rejects(fetchCodexJson(CODEX_USAGE_URL, auth, signal, 1000, "test", { fetchFn }), (error: Error) => {
        assert.doesNotMatch(error.message, /private|hidden|eyJ/);
        return true;
      });
    }
  });

  it("enforces HTTP hardening (64KB cap, redirect:error, chatgpt.com origin only, no User-Agent)", async () => {
    const auth = buildCodexRequestAuth(makeJwtAccessToken("acc-sec"), "acc-sec");
    const sig = new AbortController().signal;

    await assert.rejects(
      () => fetchCodexJson("https://evil.example.com/backend-api/wham/usage", auth, sig, 5_000, "test"),
      /non-ChatGPT origin/i,
    );

    let seenRedirect: RequestRedirect | undefined;
    let seenHeaders: Record<string, string> | undefined;
    await assert.rejects(
      () =>
        fetchCodexJson(CODEX_USAGE_URL, auth, sig, 5_000, "test", {
          fetchFn: async (_u, init) => {
            seenRedirect = init?.redirect;
            seenHeaders = init?.headers as Record<string, string>;
            return makeJsonResponse({}, { redirected: true });
          },
        }),
      /redirected response/i,
    );
    assert.equal(seenRedirect, "error");
    assert.equal(
      Object.keys(seenHeaders ?? {}).some((k) => k.toLowerCase() === "user-agent"),
      false,
    );

    const oversized = JSON.stringify({ data: "x".repeat(MAX_SUCCESS_BODY_BYTES + 100) });
    await assert.rejects(
      () =>
        fetchCodexJson(CODEX_USAGE_URL, auth, sig, 5_000, "test", {
          fetchFn: async () => makeJsonResponse(oversized),
        }),
      /exceeded 65536 bytes/i,
    );
  });

  it("strictly validates Codex Reset Credits (malformed credits[] errors without degradation, JWT match, idempotent redeem_request_id)", async () => {
    assert.throws(
      () => normalizeCodexResetCreditsPayload({ available_count: 1, credits: ["not-an-object"] }),
      /malformed credit entry/i,
    );
    assert.throws(
      () => normalizeCodexResetCreditsPayload({ available_count: 1, credits: [{ status: "available" }] }),
      /invalid credit entry/i,
    );
    assert.throws(
      () =>
        normalizeCodexResetCreditsPayload({
          available_count: 1,
          credits: [{ id: "", status: "available", reset_type: "codex_rate_limits" }],
        }),
      /invalid credit ID/i,
    );
    assert.throws(
      () =>
        normalizeCodexResetCreditsPayload({
          available_count: 1,
          credits: [
            {
              id: "cred-1",
              status: "available",
              reset_type: "codex_rate_limits",
              expires_at: "not-a-date",
            },
          ],
        }),
      /invalid expiration time/i,
    );

    const validAccess = makeJwtAccessToken("acct-match");
    assert.throws(
      () =>
        verifyCodexResetAuth(validAccess, {
          type: "oauth",
          access: validAccess,
          refresh: "r1",
          accountId: "acct-DIFFERENT",
        }),
      /matching account ID/i,
    );
    assert.throws(
      () =>
        verifyCodexResetAuth("not-a-jwt", {
          type: "oauth",
          access: "not-a-jwt",
          refresh: "r1",
          accountId: "acct-match",
        }),
      /valid account ID/i,
    );

    const verifiedAuth = verifyCodexResetAuth(validAccess, {
      type: "oauth",
      access: validAccess,
      refresh: "r1",
      accountId: "acct-match",
    });
    assert.equal(verifiedAuth.headers["chatgpt-account-id"], "acct-match");

    const availability = await listCodexResetCredits(verifiedAuth, new AbortController().signal, 5_000, async () =>
      makeJsonResponse({
        available_count: 1,
        credits: [
          {
            id: "credit-abc",
            status: "available",
            reset_type: "codex_rate_limits",
            title: "Weekly reset",
            description: "Resets limits",
            expires_at: "2027-01-01T00:00:00Z",
          },
        ],
      }),
    );
    assert.equal(availability.availableCount, 1);
    assert.equal(availability.options[0]?.creditId, "credit-abc");

    const sentBodies: unknown[] = [];
    const fixedRedeemId = "11111111-2222-4333-8444-555555555555";
    const outcome = await consumeCodexResetCredit(
      verifiedAuth,
      availability.options[0]!,
      fixedRedeemId,
      new AbortController().signal,
      5_000,
      async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return makeJsonResponse({ code: "reset", windows_reset: 2 });
      },
    );
    assert.deepEqual(outcome, { code: "reset", windowsReset: 2 });
    assert.deepEqual(sentBodies[0], {
      redeem_request_id: fixedRedeemId,
      credit_id: "credit-abc",
    });
  });

  it("renders only quota and countdowns regardless of refresh TTL, hiding on non-Codex", () => {
    const now = 200_000_000;
    const nowSec = Math.floor(now / 1_000);
    const report = normalizeCodexBackendPayload(
      {
        rate_limit: {
          primary_window: { used_percent: 18, limit_window_seconds: 5 * 3600, reset_at: nowSec + 2 * 3600 + 14 * 60 },
          secondary_window: { used_percent: 36, limit_window_seconds: 7 * 24 * 3600, reset_at: nowSec + 5 * 24 * 3600 },
        },
      },
      now,
    );
    const codexModel = { id: "gpt-6.2-sol", provider: "openai-codex" };

    const input = { model: codexModel, accountLabel: "codex6", quota: report };
    assert.equal(statusline(input, now).text, "codex6 · 5h 82% (2h14m) · 7d 64% (5d)");
    assert.equal(statusline(input, now + 16 * 60_000).text, "codex6 · 5h 82% (1h58m) · 7d 64% (4d23h)");
    assert.equal(statusline({ ...input, model: { id: "other", provider: "anthropic" } }, now).text, undefined);
  });

  it("checks previously consumed quota only on the next user run, with input cancellation and named OAuth", async () => {
    const now = 300_000_000;
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    const work = makeOAuthCredential("work");
    const key = quotaKey(work);

    let pauseGate!: () => void;
    let pauseCount = 0;
    let fetchCount = 0;

    const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["work", work] });
    await store.write({ version: 1, accounts: { work } });

    piCodexExtension(harness.pi as any, {
      store,
      cacheStore,
      provider: createMockCodexAdapter(),
      now: () => now,
      delay: (_ms, signal) => {
        pauseCount += 1;
        return new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          pauseGate = resolve;
        });
      },
      fetchFn: async () => {
        fetchCount += 1;
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });

    await harness.emit("session_start");
    assert.equal(fetchCount, 0);

    await harness.emit("before_agent_start");
    await harness.emit("turn_start");
    await harness.emit("agent_end", { messages: [
      { role: "assistant", provider: "openai-codex", stopReason: "stop", usage: { totalTokens: 30 } },
    ] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pauseCount, 0, "idle time must not schedule a check");
    assert.ok((await cacheStore.readAsync()).activity?.[key]);
    await harness.emit("before_agent_start");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pauseCount, 1);
    await harness.emit("input", { text: "hello" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, 0);

    // A short run that ends before dispatch must not leave a pending idle request.
    await harness.emit("before_agent_start");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pauseCount, 2);
    await harness.emit("agent_end", { messages: [] });
    pauseGate();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, 0);
    assert.deepEqual((await cacheStore.readAsync()).passiveTimestamps, []);

    // New run checks the last run's consumption, even across tool turns.
    await harness.emit("before_agent_start");
    await harness.emit("turn_start");
    await harness.emit("turn_start");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pauseCount, 3);
    pauseGate();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCount, 1);
    const cached = await cacheStore.readAsync();
    assert.ok(cached.accounts[key], "named login usage should be cached");
    assert.equal(cached.activity?.[key], undefined);
    await harness.emit("session_shutdown");
  });

  it("forbids polling, speed controls and custom upstream branding in source", () => {
    const srcDir = join(process.cwd(), "src");
    const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    assert.ok(files.length > 0);
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), "utf8");
      assert.equal(/\bsetInterval\s*\(/.test(content), false, `${file} must not use setInterval`);
      assert.equal(/service_tier/i.test(content), false, `${file} must not mention service_tier`);
      assert.equal(/["']\/fast["']|registerCommand\(\s*["']fast["']/.test(content), false, `${file} must not register /fast`);
      assert.equal(/pi-usage/.test(content), false, `${file} must not reference pi-usage`);
    }
  });
});
