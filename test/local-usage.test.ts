import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { it } from "node:test";
import piCodexExtension from "../src/index.ts";
import { AccountStore } from "../src/accounts/store.ts";
import { buildCodexRequestAuth, CodexHttpError, normalizeCodexBackendPayload, quotaKey } from "../src/quota/client.ts";
import { FileAccountStorageBackend } from "../src/shared/storage.ts";
import { CodexUsageController } from "../src/quota/refresh.ts";
import { projectQuota } from "../src/quota/windows.ts";
import {
  ACTIVE_CACHE_TTL_MS,
  canRunPassiveRefresh,
  LONG_RUN_REFRESH_MS,
  PASSIVE_DAILY_LIMIT,
  USAGE_CACHE_FILE,
  UsageCacheStore,
} from "../src/quota/store.ts";
import {
  createMockCodexAdapter, createMockPiHarness, makeCodexUsagePayload, makeJsonResponse, makeOAuthCredential, makeTempDir,
  codexModel as model, InMemoryAccountStorageBackend,
} from "./test-helpers.ts";

const auth = buildCodexRequestAuth(makeOAuthCredential("acct").access);
const nativeKey = quotaKey(makeOAuthCredential("acct"));
const signal = new AbortController().signal;
const target = { accountKey: "default", signal, resolveAuth: async () => auth };

function setup(cacheStore: UsageCacheStore, now: () => number, delay = async () => {}) {
  const work = makeOAuthCredential("acct");
  const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["work", work] });
  const requests: string[] = [];
  const backend = new InMemoryAccountStorageBackend();
  backend.value = JSON.stringify({ version: 1, accounts: { work } });
  piCodexExtension(harness.pi as any, {
    store: new AccountStore(backend),
    provider: createMockCodexAdapter(),
    cacheStore,
    now,
    delay,
    fetchFn: async (url) => {
      requests.push(String(url));
      return makeJsonResponse(makeCodexUsagePayload());
    },
  });
  return { harness, requests };
}

it("repaints idle countdown and reset boundaries, not refresh TTLs, then stops on model switch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100_000_000;
  const step = (ms: number) => { now += ms; t.mock.timers.tick(ms); };
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const report = normalizeCodexBackendPayload({ rate_limit: {
    primary_window: { used_percent: 18, reset_at: now / 1000 + 65 },
    secondary_window: { used_percent: 36, reset_at: now / 1000 + 86_410 },
  } }, now - ACTIVE_CACHE_TTL_MS);
  await cache.recordSuccess({
    accountKey: nativeKey, report, fetchedAt: now - ACTIVE_CACHE_TTL_MS + 15_000,
  });
  const { harness, requests } = setup(cache, () => now);
  const reads = t.mock.method(cache, "readAsync");
  await harness.emit("session_start");
  const initialReads = reads.mock.callCount();
  assert.equal(harness.statuses.length, 1);
  assert.equal(harness.lastStatus(), "work · 5h 82% (2m) · 7d 64% (1d1m)");
  step(4_999);
  assert.equal(harness.statuses.length, 1);
  step(1);
  assert.equal(harness.lastStatus(), "work · 5h 82% (1m) · 7d 64% (1d1m)");
  step(5_000);
  assert.match(harness.lastStatus()!, /7d 64% \(1d\)/);
  const paints = harness.statuses.length;
  step(5_000);
  assert.equal(harness.statuses.length, paints);
  step(50_000);
  assert.equal(harness.lastStatus(), "work · 5h ≈100% · 7d 64% (1d)");
  step(86_345_000);
  assert.equal(harness.lastStatus(), "work · 5h ≈100% · 7d ≈100%");
  assert.equal(reads.mock.callCount(), initialReads);
  await harness.pi.setModel(harness.ctx.modelRegistry.getAll()[1]!);
  step(60_000);
  assert.equal(harness.lastStatus(), undefined);
  assert.equal(requests.length, 0);
  await harness.emit("session_shutdown");
});

it("picks up atomic cache replacements and backoff from another process without polling or HTTP", async (t) => {
  const tmp = makeTempDir();
  t.after(tmp.cleanup);
  const path = join(tmp.dir, USAGE_CACHE_FILE);
  const now = Date.now();
  const writer = new UsageCacheStore(new FileAccountStorageBackend(path));
  const { harness, requests } = setup(new UsageCacheStore(new FileAccountStorageBackend(path)), () => now);
  await harness.emit("session_start");
  const expectStatus = async (pattern: RegExp) => {
    for (let i = 0; i < 100 && !pattern.test(harness.lastStatus() ?? ""); i++) await wait(20);
    assert.match(harness.lastStatus()!, pattern);
  };
  assert.equal(harness.lastStatus(), "work");
  await writer.recordSuccess({
    accountKey: nativeKey, report: normalizeCodexBackendPayload(makeCodexUsagePayload(), now),
    fetchedAt: now,
  });
  await expectStatus(/· 5h 82%/);
  await writer.recordFailure({ error: new CodexHttpError("429", { kind: "rate_limit" }), now });
  await wait(150);
  assert.match(harness.lastStatus()!, /· 5h 82%/);
  await harness.emit("session_shutdown");
  await writer.updateAsync((data) => ({ ...data, backoff: undefined }));
  await wait(150);
  assert.equal(harness.lastStatus(), undefined);
  assert.equal(requests.length, 0);
});

it("reserves the final passive slot atomically after both processes already passed the pause", async (t) => {
  const tmp = makeTempDir();
  t.after(tmp.cleanup);
  const path = join(tmp.dir, USAGE_CACHE_FILE);
  const now = Date.now();
  const stores = [0, 1].map(() => new UsageCacheStore(new FileAccountStorageBackend(path)));
  await stores[0].updateAsync((data) => ({
    ...data, activity: { "account-0": {}, "account-1": {} },
    passiveTimestamps: Array(PASSIVE_DAILY_LIMIT - 1).fill(now - 3_600_000),
  }));
  let requests = 0;
  let ready = 0;
  let release!: () => void;
  const bothReady = new Promise<void>((resolve) => { release = resolve; });
  const controllers = stores.map((store) => new CodexUsageController(store, {
    now: () => now,
    delay: async () => {},
    fetchFn: async () => {
      requests++;
      return makeJsonResponse(makeCodexUsagePayload());
    },
  }));
  const outcomes = await Promise.all(controllers.map((controller, i) => controller.runPassiveRefresh({
    accountKey: `account-${i}`, signal, isStillCurrent: () => true,
    resolveAuth: async () => {
      if (++ready === 2) release();
      await bothReady;
      return auth;
    },
  })));
  assert.deepEqual(outcomes.sort(), ["skipped", "updated"]);
  assert.equal(requests, 1);
  const cache = await stores[0].readAsync();
  assert.equal(cache.passiveTimestamps.length, PASSIVE_DAILY_LIMIT);
  assert.equal(cache.request, undefined);
});

it("blocks concurrent manual and check-all dispatch, then shares cooldown even after a failed request", async (t) => {
  const tmp = makeTempDir();
  t.after(tmp.cleanup);
  const path = join(tmp.dir, USAGE_CACHE_FILE);
  let release!: () => void;
  let started!: () => void;
  const fetching = new Promise<void>((resolve) => { started = resolve; });
  const response = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const create = () => new CodexUsageController(new UsageCacheStore(new FileAccountStorageBackend(path)), {
    fetchFn: async () => {
      if (++calls === 1) { started(); await response; }
      return makeJsonResponse({}, { status: 401 });
    },
  });
  const a = create();
  const b = create();
  const first = a.manualRefresh(target);
  await fetching;
  try {
    const concurrent = await b.manualRefresh(target);
    assert.equal(concurrent.status, "error");
    assert.match(concurrent.message, /in progress/);
    const all = await b.checkAllAccounts([{
      accountKey: "other", label: "other", isActive: false, resolveAuth: async () => ({ status: "ready", auth }),
    }], signal);
    assert.equal(all[0].status, "skipped");
  } finally {
    release();
    await first;
  }
  assert.equal((await b.manualRefresh(target)).status, "cooldown");
  assert.equal(calls, 1);
});

it("preserves 429/403 and 5xx on cancellation without waiting for a stalled error body", async () => {
  for (const status of [429, 403, 503]) {
    const now = Date.now();
    const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
    const caller = new AbortController();
    let calls = 0;
    const controller = new CodexUsageController(cache, {
      now: () => now,
      fetchFn: async () => {
        calls++;
        const response = new Response(new ReadableStream(), { status, headers: { "Retry-After": "600" } });
        queueMicrotask(() => caller.abort());
        return response;
      },
    });
    await assert.rejects(controller.manualRefresh({ ...target, signal: caller.signal }), { name: "AbortError" });
    await wait(0);
    assert.equal((await cache.readAsync()).backoff?.until, now + (status === 503 ? 300_000 : 600_000));
    assert.equal((await controller.manualRefresh({ ...target, accountKey: "another" })).status, "backoff");
    assert.equal(calls, 1);
  }
});

it("retains the passive budget after dispatch even if the caller cancels", async () => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const cancel = new AbortController();
  await cache.recordConsumption(target.accountKey);
  const controller = new CodexUsageController(cache, {
    delay: async () => {},
    fetchFn: async () => {
      cancel.abort();
      throw cancel.signal.reason;
    },
  });
  const result = await controller.runPassiveRefresh({ ...target, signal: cancel.signal, isStillCurrent: () => true });
  assert.equal(result, "cancelled");
  // A waiter may detach before the shared request has completed its cleanup.
  await wait(0);
  const snapshot = await cache.readAsync();
  assert.equal(snapshot.request, undefined);
  assert.equal(snapshot.passiveTimestamps.length, 1);
  assert.ok(snapshot.nextPassiveNotBefore! > Date.now());
  assert.equal((await controller.manualRefresh(target)).status, "cooldown");
});

it("rechecks backoff under lock after resolving auth, even for a post-reset refresh", async () => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  let calls = 0;
  const controller = new CodexUsageController(cache, {
    fetchFn: async () => { calls++; return makeJsonResponse(makeCodexUsagePayload()); },
  });
  const result = await controller.manualRefresh({
    ...target,
    bypassCooldown: true,
    resolveAuth: async () => {
      await cache.recordFailure({
        error: new CodexHttpError("403", { kind: "rate_limit" }), now: Date.now(),
      });
      return auth;
    },
  });
  assert.equal(result.status, "backoff");
  assert.equal(calls, 0);
});

it("expires abandoned reservations and never lets a late completion release a newer one", async () => {
  let now = 100_000_000;
  const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const params = { accountKey: "a", kind: "manual" as const, now: () => now, random: () => 0, timeoutMs: 10_000, signal };
  const first = await store.reserveRequest(params);
  now += 16_000;
  const second = await store.reserveRequest({ ...params, accountKey: "b" });
  const cache = await store.recordFailure({ error: new Error("late"), requestId: first, now });
  assert.equal(cache.request?.id, second);
});

it("requires both consumption and TTL expiry across processes; a reset alone is not a request trigger", async (t) => {
  const tmp = makeTempDir();
  t.after(tmp.cleanup);
  const path = join(tmp.dir, USAGE_CACHE_FILE);
  const a = new UsageCacheStore(new FileAccountStorageBackend(path));
  const b = new UsageCacheStore(new FileAccountStorageBackend(path));
  const at = Date.now();
  const report = normalizeCodexBackendPayload({ rate_limit: {
    primary_window: { used_percent: 23, reset_at: Math.floor(at / 1000) + 30 },
  } }, at);
  const save = () => a.recordSuccess({ accountKey: "default", report, fetchedAt: at });
  await save();
  const due = at + ACTIVE_CACHE_TTL_MS;
  assert.equal(canRunPassiveRefresh(await b.readAsync(), "default", due), false);
  await a.recordConsumption("other");
  assert.equal(canRunPassiveRefresh(await b.readAsync(), "default", due), false);
  await b.recordConsumption("default");
  const consumed = await a.readAsync();
  assert.equal(canRunPassiveRefresh(consumed, "default", due - 1), false);
  assert.equal(canRunPassiveRefresh(consumed, "default", due), true);
  await save();
  const updated = await b.readAsync();
  assert.equal(canRunPassiveRefresh(updated, "default", due), false);
  assert.ok(updated.activity?.other);
});

it("does not lose new consumption during a concurrent quota GET or on a failed GET", async () => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  await cache.recordConsumption("default");
  const controller = new CodexUsageController(cache, {
    fetchFn: async () => {
      await cache.recordConsumption("default");
      return makeJsonResponse(makeCodexUsagePayload());
    },
  });
  assert.equal((await controller.manualRefresh(target)).status, "live");
  assert.ok((await cache.readAsync()).activity?.default);
  const failing = new CodexUsageController(cache, { fetchFn: async () => makeJsonResponse({}, { status: 503 }) });
  await failing.manualRefresh({ ...target, bypassCooldown: true });
  assert.ok((await cache.readAsync()).activity?.default);
});

it("uses normal Codex stream quota for the footer without replacing detailed cache or spending HTTP budget", async () => {
  const now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const old = now - ACTIVE_CACHE_TTL_MS;
  await cache.recordSuccess({ accountKey: nativeKey, fetchedAt: old,
    report: normalizeCodexBackendPayload(makeCodexUsagePayload(), old) });
  const { harness, requests } = setup(cache, () => now);
  await harness.emit("session_start");
  await harness.emit("before_agent_start");
  await harness.emit("provider_stream_event", {
    provider: model.provider, model: model.id, data: {
      type: "codex.rate_limits", limit_id: "codex", rate_limits: {
        primary: { used_percent: 31, window_minutes: 300, reset_at: Math.floor(now / 1000) + 3600 },
      }, private_field: "not-persisted",
    },
  });
  await harness.emit("agent_end", { messages: [
    { role: "assistant", provider: model.provider, stopReason: "stop", usage: { output: 20 } },
  ] });
  assert.match(harness.lastStatus()!, /· 5h 69%/);
  const snapshot = await cache.readAsync();
  assert.equal(snapshot.accounts[nativeKey].fetchedAt, old);
  assert.doesNotMatch(JSON.stringify(snapshot), /not-persisted/);
  await harness.emit("before_agent_start");
  await wait(5);
  assert.equal(requests.length, 0);
  assert.deepEqual((await cache.readAsync()).passiveTimestamps, []);
  await harness.emit("session_shutdown");
});

it("cancels a pending GET when an ordinary response supplies valid quota headers", async () => {
  const now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  await cache.recordConsumption(nativeKey, undefined, now - 1000);
  let release!: () => void;
  let started!: () => void;
  const paused = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { harness, requests } = setup(cache, () => now, async () => { started(); await gate; });
  await harness.emit("session_start");
  await harness.emit("before_agent_start");
  await paused;
  await harness.emit("after_provider_response", { status: 200, headers: {
    "x-codex-primary-used-percent": "42",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(Math.floor(now / 1000) + 3600),
    "set-cookie": "not-persisted",
  } });
  release();
  await wait(5);
  await harness.emit("agent_end", { messages: [
    { role: "assistant", provider: model.provider, stopReason: "stop", usage: { totalTokens: 20 } },
  ] });
  assert.equal(requests.length, 0);
  assert.match(harness.lastStatus()!, /5h 58%/);
  assert.doesNotMatch(JSON.stringify(await cache.readAsync()), /not-persisted/);
  await harness.emit("session_shutdown");
});

const toolTurn = {
  role: "assistant", provider: model.provider, model: model.id, stopReason: "toolUse", usage: { totalTokens: 42 },
};

it("merges partial observations in one turn but never replays a snapshot for an unmeasured tool turn", async () => {
  let now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const { harness, requests } = setup(cache, () => now);
  const reset = Math.floor(now / 1000) + 3600;
  await harness.emit("session_start");
  await harness.emit("before_agent_start");
  await harness.emit("turn_start");
  await harness.emit("after_provider_response", { status: 200, headers: {
    "x-codex-primary-used-percent": "5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(reset),
    "x-codex-secondary-used-percent": "81", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": String(reset + 86400),
  } });
  now += 1000;
  await harness.emit("provider_stream_event", { provider: model.provider, model: model.id, data: {
    type: "codex.rate_limits", rate_limits: { primary: { used_percent: 17, window_minutes: 300, reset_at: reset } },
  } });
  assert.equal((await cache.readAsync()).accounts[nativeKey], undefined);
  await harness.emit("turn_end", { message: toolTurn });
  const entry = (await cache.readAsync()).accounts[nativeKey];
  assert.deepEqual(entry.windows.map((w) => [w.remaining, w.measuredAt]), [[83, now], [19, now - 1000]]);
  assert.equal(entry.capacity?.anchor?.primary, 95, "learn only from the paired header, not the merged preview");
  assert.equal(entry.capacity?.anchor?.weekly, 19);
  await harness.emit("turn_start");
  now += 1000;
  await harness.emit("turn_end", { message: toolTurn });
  await harness.emit("agent_end", { messages: [toolTurn, toolTurn] });
  const dirty = (await cache.readAsync()).accounts[nativeKey];
  assert.deepEqual(dirty.capacity, entry.capacity);
  assert.deepEqual(projectQuota(dirty, now).map((w) => w.remaining), [null, null]);
  assert.deepEqual(projectQuota(dirty, reset * 1000).map((w) => w.remaining), [100, null]);
  assert.equal(harness.lastStatus(), "work");
  assert.deepEqual(requests, []);
  await harness.emit("session_shutdown");
});

it("interrupts learning when a later partial stream update restores quota within the same turn", async () => {
  let now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const { harness, requests } = setup(cache, () => now);
  const reset = Math.floor(now / 1000) + 3600;
  await harness.emit("session_start");
  await harness.emit("before_agent_start");
  await harness.emit("turn_start");
  await harness.emit("after_provider_response", { status: 200, headers: {
    "x-codex-primary-used-percent": "40", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(reset),
    "x-codex-secondary-used-percent": "15", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": String(reset + 86400),
  } });
  now += 1000;
  await harness.emit("provider_stream_event", { provider: model.provider, model: model.id, data: {
    type: "codex.rate_limits", rate_limits: { primary: { used_percent: 20, window_minutes: 300, reset_at: reset } },
  } });
  await harness.emit("turn_end", { message: toolTurn });
  const entry = (await cache.readAsync()).accounts[nativeKey];
  assert.deepEqual(entry.windows.map((w) => w.remaining), [80, 85]);
  assert.equal(entry.capacity?.anchor, undefined);
  assert.deepEqual(requests, []);
  await harness.emit("session_shutdown");
});

it("checks a long run only at the next model boundary after 20 minutes of work and actual usage", async () => {
  let now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const { harness, requests } = setup(cache, () => now);
  await harness.emit("session_start");
  await harness.emit("before_agent_start");
  await harness.emit("turn_start");
  await harness.emit("turn_end", { message: toolTurn });
  now += 20 * 60_000 - 1;
  await harness.emit("turn_start");
  await harness.emit("turn_end", { message: toolTurn });
  now++;
  await wait(0);
  assert.equal(requests.length, 0, "crossing the time threshold alone cannot query usage");
  await harness.emit("turn_start");
  await wait(0);
  assert.equal(requests.length, 1);
  const snapshot = await cache.readAsync();
  assert.equal(snapshot.passiveTimestamps.length, 1);
  assert.equal(snapshot.activity?.[nativeKey], undefined);
  assert.match(harness.lastStatus()!, /5h 82%/);
  await harness.emit("agent_end", { messages: [toolTurn, toolTurn] });
  assert.equal((await cache.readAsync()).activity?.[nativeKey], undefined, "must not re-mark already queried turns");
  await harness.emit("session_shutdown");
});

it("shows native quota immediately and waits another 20 minutes after that snapshot for a long-run check", async () => {
  let now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const { harness, requests } = setup(cache, () => now);
  await harness.emit("session_start");
  await harness.emit("before_agent_start");
  await harness.emit("turn_start");
  now += 12 * 60_000;
  await harness.emit("after_provider_response", { status: 200, headers: {
    "x-codex-primary-used-percent": "52",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(Math.floor(now / 1000) + 3600),
  } });
  await wait(0);
  assert.match(harness.lastStatus()!, /5h 48%/, "before the tools or run finish");
  await harness.emit("turn_end", { message: toolTurn });
  assert.equal((await cache.readAsync()).accounts[nativeKey].windows[0].measuredAt, now);
  now += LONG_RUN_REFRESH_MS - 1;
  await harness.emit("turn_start");
  await wait(0);
  assert.equal(requests.length, 0);
  await harness.emit("turn_end", { message: toolTurn });
  now++;
  await harness.emit("turn_start");
  await wait(0);
  assert.equal(requests.length, 1);
  await harness.emit("turn_end", { message: toolTurn });
  now += 15 * 60_000;
  await harness.emit("turn_start");
  await wait(0);
  assert.equal(requests.length, 1, "normal 10m TTL must not shorten a long-run interval");
  await harness.emit("session_shutdown");
});

it("rechecks the stricter long-run TTL under lock when another process supplies quota during auth", async () => {
  const now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  await cache.recordConsumption("default");
  let calls = 0;
  const controller = new CodexUsageController(cache, {
    now: () => now, delay: async () => {},
    fetchFn: async () => { calls++; return makeJsonResponse(makeCodexUsagePayload()); },
  });
  const result = await controller.runPassiveRefresh({
    ...target, isStillCurrent: () => true, longRun: true,
    resolveAuth: async () => {
      await cache.recordConsumption("default", normalizeCodexBackendPayload(makeCodexUsagePayload(), now - 15 * 60_000).windows);
      return auth;
    },
  });
  assert.equal(result, "skipped");
  assert.equal(calls, 0);
  const snapshot = await cache.readAsync();
  assert.deepEqual(snapshot.passiveTimestamps, []);
  assert.equal(canRunPassiveRefresh(snapshot, "default", now), true, "ordinary user run still uses 10m");
});

it("never starts long-run work for custom prompts or empty turns, and cancels a pending check on run end", async () => {
  let now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  let release!: () => void;
  let pauses = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { harness, requests } = setup(cache, () => now, async () => { pauses++; await gate; });
  await harness.emit("session_start");
  await harness.emit("before_agent_start", { messageType: "user" });
  await harness.emit("turn_end", { message: { ...toolTurn, usage: { totalTokens: 0 } } });
  now += LONG_RUN_REFRESH_MS;
  await harness.emit("turn_start");
  await wait(0);
  assert.equal(pauses, 0);
  await harness.emit("turn_end", { message: toolTurn });
  await harness.emit("turn_start");
  await harness.emit("turn_start");
  await wait(0);
  assert.equal(pauses, 1, "overlapping checks must not be queued");
  await harness.emit("agent_end", { messages: [toolTurn] });
  release();
  await harness.emit("before_agent_start", { messageType: "custom" });
  await harness.emit("turn_end", { message: toolTurn });
  now += LONG_RUN_REFRESH_MS;
  await harness.emit("turn_start");
  await wait(0);
  assert.equal(pauses, 1);
  assert.equal(requests.length, 0);
  assert.deepEqual((await cache.readAsync()).passiveTimestamps, []);
  await harness.emit("session_shutdown");
});

it("ignores failed, aborted, zero-token and non-Codex runs", async () => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const { harness, requests } = setup(cache, Date.now);
  await harness.emit("session_start");
  for (const stopReason of ["error", "aborted"]) {
    await harness.emit("agent_end", { messages: [{ role: "assistant", provider: model.provider, stopReason, usage: { totalTokens: 1 } }] });
    await wait(5);
  }
  await harness.emit("agent_end", { messages: [
    { role: "assistant", provider: model.provider, usage: { totalTokens: 0 } },
    { role: "assistant", provider: "anthropic", usage: { totalTokens: 10 } },
  ] });
  assert.equal((await cache.readAsync()).activity, undefined);
  await harness.emit("before_agent_start");
  await wait(5);
  assert.equal(requests.length, 0);
  assert.deepEqual((await cache.readAsync()).passiveTimestamps, []);
  await harness.emit("session_shutdown");
});
