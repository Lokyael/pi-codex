import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import piCodexExtension from "../src/index.ts";
import { AccountStore } from "../src/accounts/store.ts";
import { FAIL_CLOSED_API_KEY } from "../src/accounts/auth.ts";
import { normalizeCodexBackendPayload, quotaKey } from "../src/quota/client.ts";
import { SessionOccupancy, STATE_FILE } from "../src/sessions/occupancy.ts";
import { INACTIVE_CACHE_TTL_MS, UsageCacheStore } from "../src/quota/store.ts";
import {
  codexModel as model, createMockCodexAdapter, createMockPiHarness, InMemoryAccountStorageBackend,
  makeCodexUsagePayload, makeOAuthCredential, makeTempDir,
} from "./test-helpers.ts";

const placeholder = { provider: "unknown", id: "unknown", api: "unknown", name: "unknown", baseUrl: "", reasoning: false };
const settings = { defaultProvider: model.provider, defaultModel: model.id };
const work = makeOAuthCredential("private-id");
const key = quotaKey(work);

function fixture(t: TestContext) {
  const { dir, cleanup } = makeTempDir();
  t.after(cleanup);
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const state = new SessionOccupancy(dir);
  const now = Date.now();
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const seed = (accountKey = key, report = normalizeCodexBackendPayload(makeCodexUsagePayload(), now)) =>
    cache.recordSuccess({ accountKey, report, fetchedAt: report.capturedAt });
  const fetchFn = t.mock.fn(async (): Promise<Response> => assert.fail("selection must stay offline"));
  t.after(() => assert.equal(fetchFn.mock.callCount(), 0));
  const open = (options: Parameters<typeof createMockPiHarness>[0] = {}, provider = createMockCodexAdapter()) => {
    const h = createMockPiHarness({ initialModel: model, mode: "rpc", ...options });
    piCodexExtension(h.pi as any, {
      store, agentDir: dir, provider, bindRetryDelaysMs: [],
      cacheStore: cache, now: () => now, fetchFn,
    });
    return h;
  };
  return { dir, store, open, state, cache, seed, now };
}

async function choose(h: ReturnType<typeof createMockPiHarness>, name: string, action = "Switch account") {
  let label: string | undefined;
  const steps = [name, action];
  h.ctx.ui.select = async (_, options) => {
    const step = steps.shift();
    if (!step) return;
    const match = options.find((option) => option.includes(step));
    if (step === name) label = match;
    return match;
  };
  await h.commands.get("codex")!.handler("", h.ctx);
  assert.equal(steps.length, 0);
  return label!;
}

it("assigns concurrent new conversations distinct free identities from local reports and model snapshots", async (t) => {
  const { store, state, open, seed, cache, now } = fixture(t);
  const busy = makeOAuthCredential("busy");
  const team = makeOAuthCredential("team");
  const empty = makeOAuthCredential("empty");
  await store.write({ version: 1, accounts: { work, team, teamAlias: team, busy, empty } });
  assert.ok(state.set(quotaKey(busy), true));
  await seed(quotaKey(busy));
  await seed(quotaKey(empty), normalizeCodexBackendPayload({ rate_limit: {
    primary_window: { used_percent: 1 }, secondary_window: { used_percent: 100 },
  } }, now));
  await seed(quotaKey(team));
  await cache.recordConsumption(key, normalizeCodexBackendPayload(makeCodexUsagePayload(), now).windows);
  const before = await cache.readAsync();
  const sessions = [open(), open(), open()];
  await Promise.all(sessions.map((h) => h.emit("session_start", { reason: "new" })));
  const chosen = sessions.map((h) => h.runtimeApiKeys.get(model.provider));
  assert.deepEqual(chosen.sort(), [team.access, work.access, FAIL_CLOSED_API_KEY].sort());
  for (const h of sessions) {
    const auth = h.runtimeApiKeys.get(model.provider);
    if (auth === FAIL_CLOSED_API_KEY) {
      assert.equal(h.entries.length, 0);
      assert.match(h.notifications.at(-1)!.message, /\/codex/);
    } else {
      const account = auth === team.access ? "team" : "work";
      assert.deepEqual(h.entries.map((e) => e.data), [{ version: 1, sessionId: "session-1", account,
        key: quotaKey(account === "team" ? team : work) }]);
    }
    await h.emit("session_shutdown");
  }
  assert.deepEqual([...state.counts()!], [[quotaKey(busy), 1]]);
  assert.deepEqual(await cache.readAsync(), before);
});

it("ranks free seats by remaining quota rather than refresh TTL on startup and /new", async (t) => {
  const { store, state, dir, open, seed, cache, now } = fixture(t);
  const accounts = { aLow: makeOAuthCredential("low"), work, busy: makeOAuthCredential("busy"), taken: makeOAuthCredential("taken") };
  await store.write({ version: 1, accounts });
  const report = (minutes: number, primary: number, weekly: number) => normalizeCodexBackendPayload({ rate_limit: {
    primary_window: { used_percent: 100 - primary, reset_at: Math.floor(now / 1000) + 3 * 3600 },
    secondary_window: { used_percent: 100 - weekly, reset_at: Math.floor(now / 1000) + 4 * 86400 },
  } }, now - minutes * 60_000);
  await seed(key, report(63, 100, 21));
  await cache.recordConsumption(key, report(33, 83, 19).windows);
  await cache.recordConsumption(quotaKey(accounts.aLow), report(35, 1, 40).windows);
  await seed(quotaKey(accounts.busy), report(2, 96, 12));
  await seed(quotaKey(accounts.taken), report(1, 93, 19));
  assert.ok(state.set(quotaKey(accounts.busy), true));
  assert.ok(new SessionOccupancy(dir).set(quotaKey(accounts.taken), true));
  const before = await cache.readAsync();
  for (const reason of ["startup", "new"]) {
    const h = open({ initialModel: placeholder, settings });
    await h.emit("session_start", { reason });
    assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
    assert.equal(h.lastStatus(), "work · 5h 83% (3h) · 7d 19% (4d)");
    assert.equal(h.entries.filter((e) => e.customType === "pi-codex-selection").length, 1);
    assert.equal(h.notifications.length, 0);
    const next = open();
    await next.emit("session_start", { reason });
    assert.equal(next.runtimeApiKeys.get(model.provider), accounts.aLow.access);
    await h.emit("session_shutdown");
    await next.emit("session_shutdown");
  }
  assert.deepEqual(await cache.readAsync(), before);
});

it("checks the configured model's quota even before Pi has bound its placeholder", async (t) => {
  const { store, open, seed, now } = fixture(t);
  const limited = makeOAuthCredential("limited");
  await store.write({ version: 1, accounts: { limited, work } });
  await seed();
  const reset_at = Math.floor(now / 1000) + 3600;
  await seed(quotaKey(limited), normalizeCodexBackendPayload({
    rate_limit: { primary_window: { used_percent: 0, reset_at }, secondary_window: { used_percent: 0, reset_at } },
    additional_rate_limits: [{ metered_feature: model.id, rate_limit: { primary_window: { used_percent: 100, reset_at } } }],
  }, now));
  const h = open({ initialModel: placeholder, settings });
  await h.emit("session_start", { reason: "new" });
  assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
  assert.equal(h.setModelCalls[0].id, model.id);
  await h.emit("session_shutdown");
});

it("reserves in remaining-quota order, using stable names for otherwise equal reset estimates", async (t) => {
  const { store, state, open, seed, cache, now } = fixture(t);
  const older = makeOAuthCredential("older");
  const recent = makeOAuthCredential("recent");
  await store.write({ version: 1, accounts: { a: older, b: recent, c: recent, work } });
  await seed();
  const recovered = (secondsAgo: number) => normalizeCodexBackendPayload({ rate_limit: {
    primary_window: { used_percent: 100, reset_at: Math.floor(now / 1000) - secondsAgo },
    secondary_window: { used_percent: 36, reset_at: Math.floor(now / 1000) + 86400 },
  } }, now - 4 * 3_600_000);
  await seed(quotaKey(older), recovered(3 * 3600));
  await cache.recordConsumption(quotaKey(recent), recovered(60).windows);
  const before = await cache.readAsync();
  const first = open(), second = open();
  await first.emit("session_start");
  assert.equal(first.runtimeApiKeys.get(model.provider), older.access);
  await second.emit("session_start", { reason: "new" });
  assert.equal(second.runtimeApiKeys.get(model.provider), recent.access);
  assert.deepEqual(second.entries[0].data, { version: 1, sessionId: "session-1", account: "b", key: quotaKey(recent) });
  const rest = [open(), open()];
  await Promise.all(rest.map((h) => h.emit("session_start")));
  assert.deepEqual(rest.map((h) => h.runtimeApiKeys.get(model.provider)).sort(), [work.access, FAIL_CLOSED_API_KEY].sort());
  assert.equal(state.counts()?.size, 3);
  assert.deepEqual(await cache.readAsync(), before);
  for (const h of [first, second, ...rest]) await h.emit("session_shutdown");
});

it("keeps recovered quota eligible regardless of refresh TTL but respects backoff", async (t) => {
  const { store, open, seed, cache, now } = fixture(t);
  await store.write({ version: 1, accounts: { work } });
  const reset = (age: number) => ({ used_percent: 100, reset_at: Math.floor((now - age) / 1000) });
  for (const age of [0, INACTIVE_CACHE_TTL_MS, 5 * 3_600_000]) {
    await seed(key, normalizeCodexBackendPayload({ rate_limit: {
      primary_window: reset(age), secondary_window: reset(age + 1000),
    } }, now - 6 * 3_600_000));
    const h = open();
    await h.emit("session_start");
    assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
    await h.emit("session_shutdown");
  }
  await cache.updateAsync((data) => ({ ...data, backoff: { kind: "rate_limit", level: 0, updatedAt: now, until: now + 60_000 } }));
  const blocked = open();
  await blocked.emit("session_start");
  assert.equal(blocked.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  await blocked.emit("session_shutdown");
});

it("requires valid positive quota for the verified identity even with only one saved login", async (t) => {
  const { store, open, state, seed, cache, now } = fixture(t);
  await store.write({ version: 1, accounts: { work } });
  const unbound = async () => {
    const h = open();
    await h.emit("session_start");
    assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    assert.equal(h.entries.length, 0);
    assert.match(h.notifications.at(-1)!.message, /\/codex/);
    assert.equal(state.counts()?.size, 0);
    await h.emit("session_shutdown");
  };
  await unbound();
  await seed(quotaKey(makeOAuthCredential("other")));
  await unbound();
  const valid = normalizeCodexBackendPayload(makeCodexUsagePayload(), now);
  const [primary, weekly] = valid.windows;
  for (const report of [
    { ...valid, windows: [primary] }, { ...valid, windows: [weekly] }, { ...valid, windows: [] },
    { ...valid, windows: [{ ...primary, resetsAt: now }, weekly] },
    { ...valid, windows: [{ ...primary, remaining: 0 }, weekly] },
    { ...valid, windows: [{ ...primary, remaining: 101 }, weekly] },
    normalizeCodexBackendPayload(makeCodexUsagePayload(), now + 1),
  ]) {
    await cache.updateAsync((data) => ({ ...data, accounts: {} }));
    await seed(key, report);
    await unbound();
  }
  await cache.updateAsync((data) => ({ ...data, accounts: {} }));
  await seed();
  await store.write({ version: 1, accounts: { work: { ...work, accountId: "mismatch" } } });
  await unbound();
  await store.write({ version: 1, accounts: { work } });
  t.mock.method(cache, "readAsync", async () => { throw new Error("unreadable cache"); });
  await unbound();
});

it("does not let a newer partial snapshot hide an exhausted weekly or model limit", async (t) => {
  const { store, open, seed, cache, now } = fixture(t);
  await store.write({ version: 1, accounts: { work } });
  const exhausted = { used_percent: 100, reset_at: Math.floor(now / 1000) + 3600 };
  const primary = { primary_window: { used_percent: 10, reset_at: Math.floor(now / 1000) + 3600 } };
  const recovered = { primary_window: { used_percent: 100, reset_at: Math.floor(now / 1000) } };
  const snapshots = [
    normalizeCodexBackendPayload({ rate_limit: recovered }, now - 1000),
    normalizeCodexBackendPayload({ rate_limit: primary }, now),
  ];
  for (const payload of [
    { rate_limit: { ...primary, secondary_window: exhausted } },
    { rate_limit: { ...primary, secondary_window: primary.primary_window }, additional_rate_limits: [{ metered_feature: model.id, rate_limit: { primary_window: exhausted } }] },
  ]) {
    await seed(key, normalizeCodexBackendPayload(payload, now - 2000));
    for (const snapshot of snapshots) {
      await cache.recordConsumption(key, snapshot.windows);
      const h = open();
      await h.emit("session_start");
      assert.equal(h.entries.length, 0);
      assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
      await h.emit("session_shutdown");
    }
  }
});

it("rechecks history after waiting on cache and releases the reservation if saving fails", async (t) => {
  const { store, state, open, seed, cache } = fixture(t);
  await store.write({ version: 1, accounts: { work } });
  await seed();
  const h = open();
  const snapshot = await cache.readAsync();
  const read = t.mock.method(cache, "readAsync", async () => {
    h.entries.push({ type: "message" });
    return snapshot;
  });
  await h.emit("session_start");
  assert.deepEqual(h.entries, [{ type: "message" }]);
  assert.equal(state.counts()?.size, 0);
  await h.emit("session_shutdown");
  read.mock.restore();
  const other = open();
  other.pi.appendEntry = () => { throw new Error("session unavailable"); };
  await other.emit("session_start");
  assert.equal(other.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.equal(state.counts()?.size, 0);
  await other.emit("session_shutdown");
});

it("does not infer on resume, fork or reload, and never replaces a saved selection with a free alternative", async (t) => {
  const { store, state, open, seed } = fixture(t);
  const other = makeOAuthCredential("other");
  await store.write({ version: 1, accounts: { work, other } });
  await seed();
  for (const reason of ["resume", "fork", "reload"]) {
    const h = open();
    await h.emit("session_start", { reason });
    assert.equal(h.entries.length, 0);
    assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    await h.emit("session_shutdown");
  }
  const saved = open({ selection: ["other", other] });
  await saved.emit("session_start");
  assert.equal(saved.runtimeApiKeys.get(model.provider), other.access);
  const conflict = open({ initialEntries: saved.entries });
  await conflict.emit("session_start", { reason: "resume" });
  assert.equal(conflict.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.equal(state.counts()?.has(key), false);
  await conflict.emit("session_shutdown");
  await saved.emit("session_shutdown");
});

it("atomically avoids double automatic binding; manual sharing, moving and removal update identity counts", async (t) => {
  const { store, state, open, dir, seed } = fixture(t);
  await seed();
  await store.write({ version: 1, accounts: { work } });
  const a = open(), b = open(); // same session ID, independent open instances
  await Promise.all([a.emit("session_start"), b.emit("session_start")]);
  const [first, second] = a.runtimeApiKeys.get(model.provider) === work.access ? [a, b] : [b, a];
  assert.equal(first.runtimeApiKeys.get(model.provider), work.access);
  assert.equal(second.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.equal(state.counts()?.get(key), 1);
  await store.write({ version: 1, accounts: { work, alias: work, team: makeOAuthCredential("team-id") } });
  assert.match(await choose(second, "alias"), /Sessions: 1/);
  assert.equal(state.counts()?.get(key), 2);
  assert.equal(second.runtimeApiKeys.get(model.provider), work.access);
  assert.match(await choose(second, "team"), /Sessions: 0/);
  assert.equal(state.counts()?.get(key), 1);
  assert.equal(state.counts()?.size, 2);
  assert.equal(second.setModelCalls.length, 0);
  await choose(second, "team", "Remove account");
  assert.equal(second.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.equal(state.counts()?.size, 1);
  const path = join(dir, STATE_FILE);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(path, "utf8"), /private-id|refresh|work|session-1/);
  await first.emit("session_shutdown");
  await second.emit("session_shutdown");
  assert.equal(state.counts()?.size, 0);
  assert.equal(existsSync(join(dir, "auth.json")), false);
});

it("requires confirmation for a name without a verified identity, even with an earlier valid selection", async (t) => {
  const { open, store, state } = fixture(t);
  await store.write({ version: 1, accounts: { work } });
  const h = open({ selection: ["work", work], initialEntries: [{ type: "message" }] });
  h.entries.push({ type: "custom", customType: "pi-codex-selection",
    data: { version: 1, sessionId: "session-1", account: "work" } });
  const before = h.entries.length;
  await h.emit("session_start", { reason: "resume" });
  await h.emit("before_agent_start");
  await h.emit("turn_start");
  assert.equal(h.abortCount, 1);
  assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.equal(h.entries.length, before);
  assert.equal(state.counts()?.size, 0);
  await choose(h, "work");
  assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
  await h.emit("session_shutdown");
  const resumed = open({ initialEntries: h.entries });
  await resumed.emit("session_start", { reason: "resume" });
  assert.equal(resumed.runtimeApiKeys.get(model.provider), work.access);
  await resumed.emit("session_shutdown");
});

it("checks the saved identity's occupancy on reload, including after a refused resume", async (t) => {
  const { open, store, state, seed } = fixture(t);
  await seed();
  await store.write({ version: 1, accounts: { work } });
  const first = open();
  await first.emit("session_start");
  const other = open({ initialEntries: first.entries });
  for (const reason of ["resume", "reload"]) {
    await other.emit("session_start", { reason });
    assert.equal(other.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    assert.equal(state.counts()?.get(key), 1);
    await other.emit("session_shutdown", { reason: "reload" });
  }
  await first.emit("session_shutdown");
  await other.emit("session_start", { reason: "reload" });
  assert.equal(other.runtimeApiKeys.get(model.provider), work.access);
  await other.emit("session_shutdown");
});

it("reacquires a free seat before automatic auth retries or requires explicit sharing", async (t) => {
  const { open, store, state, seed } = fixture(t);
  const spare = makeOAuthCredential("spare");
  await seed();
  await seed(quotaKey(spare));
  await store.write({ version: 1, accounts: { work, zSpare: spare } });
  for (const busy of [false, true]) {
    let attempts = 0;
    const h = open({}, createMockCodexAdapter({ toAuth: async (cred) => {
      if (++attempts === 1) throw new Error("temporary auth failure");
      return { apiKey: cred.access };
    } }));
    await h.emit("session_start");
    assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    assert.equal(state.counts()?.size, 0);
    if (busy) assert.ok(state.set(key, true));
    await h.emit("before_agent_start");
    await h.emit("turn_start");
    assert.equal(h.abortCount, busy ? 1 : 0);
    assert.equal(attempts, busy ? 1 : 2);
    assert.equal(state.counts()?.get(key), 1);
    if (busy) {
      assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
      await choose(h, "work");
      assert.equal(state.counts()?.get(key), 2);
      state.set();
    }
    assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
    await h.emit("session_shutdown");
  }
});

it("honors live cross-process occupancy and reclaims it after an unclean exit without a TTL", async (t) => {
  const { state, dir } = fixture(t);
  const child = spawn(process.execPath, ["--import", "./test/register-hooks.ts", "--input-type=module", "-e", `
    import { SessionOccupancy } from './src/sessions/occupancy.ts';
    const state = new SessionOccupancy(process.argv[1]);
    process.send(state.set(process.argv[2], true));
    process.on('message', () => {});
  `, dir, key], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { child.kill(); });
  const [held] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
  assert.equal(held, true);
  assert.equal(state.set(key, true), false);
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  assert.equal(state.set(key, true), true);
  assert.equal(state.counts()?.get(key), 1);
  state.set();
});

it("replaces Pi's no-model placeholder and initial off level on startup and /new", async (t) => {
  const { store, open, seed } = fixture(t);
  await seed();
  await store.write({ version: 1, accounts: { work } });
  for (const reason of ["startup", "new"]) {
    const h = open({ initialModel: placeholder, settings: { ...settings, defaultThinkingLevel: "high" } });
    h.entries.push({ type: "thinking_level_change", thinkingLevel: "off" } as any);
    await h.emit("session_start", { reason });
    assert.deepEqual(h.setModelCalls, [model]);
    assert.deepEqual(h.thinkingLevels, ["high"]);
    assert.equal(h.notifications.length, 0);
    await h.emit("session_shutdown");
  }
});

it("treats PI_ACCOUNT as explicit sharing without replacing the saved identity", async (t) => {
  const { state, open, store, seed } = fixture(t);
  const team = makeOAuthCredential("team");
  await seed(quotaKey(team));
  await store.write({ version: 1, accounts: { work, team } });
  assert.ok(state.set(key, true));
  process.env.PI_ACCOUNT = "work";
  t.after(() => { delete process.env.PI_ACCOUNT; });
  const h = open({ selection: ["team", team] });
  await h.emit("session_start", { reason: "resume" });
  assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
  assert.equal(state.counts()?.get(key), 2);
  await h.emit("session_shutdown");
  delete process.env.PI_ACCOUNT;
  await h.emit("session_start", { reason: "resume" });
  assert.equal(h.runtimeApiKeys.get(model.provider), team.access);
  assert.equal(state.counts()?.get(key), 1);
  await h.emit("session_shutdown");
});

it("binds the configured model after first login to PI_ACCOUNT without changing session selection", async (t) => {
  process.env.PI_ACCOUNT = "work";
  t.after(() => { delete process.env.PI_ACCOUNT; });
  const { open } = fixture(t);
  const h = open({ initialModel: placeholder, settings });
  await h.emit("session_start");
  assert.equal(h.setModelCalls.length, 0);
  const steps = ["Add account"];
  h.ctx.ui.select = async () => steps.shift();
  h.ctx.ui.input = async () => "work";
  await h.commands.get("codex")!.handler("", h.ctx);
  assert.deepEqual(h.setModelCalls, [model]);
  assert.equal(h.runtimeApiKeys.get(model.provider), makeOAuthCredential("acc-login").access);
  assert.equal(h.entries.length, 0);
  await h.emit("session_shutdown");
});

it("never guesses without cached quota or falls back to auth.json; a manual choice binds the configured model", async (t) => {
  const { dir, store, open } = fixture(t);
  await store.write({ version: 1, accounts: { work, other: makeOAuthCredential("other") } });
  writeFileSync(join(dir, "auth.json"), "not a login");
  const h = open({ initialModel: placeholder, settings });
  await h.emit("session_start", { reason: "new" });
  assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.equal(h.setModelCalls.length, 0);
  await choose(h, "work");
  assert.equal(h.setModelCalls[0].id, model.id);
  assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
  for (const status of [403, 429]) {
    await h.emit("after_provider_response", { status, headers: {} });
    assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
  }
  assert.equal(h.abortCount, 2);
  await h.pi.setModel(h.ctx.modelRegistry.getAll()[1]!);
  await h.emit("before_agent_start");
  await h.emit("turn_start");
  assert.equal(h.abortCount, 3);
  assert.equal(readFileSync(join(dir, "auth.json"), "utf8"), "not a login");
  await h.emit("session_shutdown");
});

it("resumes the recorded account and model, rejects alias substitution, and never selects during reload", async (t) => {
  const { store, open, state } = fixture(t);
  await store.write({ version: 1, accounts: { work } });
  const h = open({ selection: ["work", work], initialModel: placeholder });
  h.entries.push({ type: "model_change", provider: model.provider, modelId: model.id } as any,
    { type: "thinking_level_change", thinkingLevel: "medium" } as any);
  await h.emit("session_start", { reason: "resume" });
  assert.equal(h.setModelCalls[0].id, model.id);
  assert.deepEqual(h.thinkingLevels, ["medium"]);
  await store.write({ version: 1, accounts: { work: makeOAuthCredential("different") } });
  await h.emit("before_agent_start");
  await h.emit("turn_start");
  assert.equal(h.abortCount, 1);
  assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.equal(state.counts()?.size, 0);
  await h.emit("session_shutdown");
  const resumed = open({ initialEntries: h.entries });
  await resumed.emit("session_start", { reason: "resume" });
  assert.equal(resumed.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  const reload = open();
  await reload.emit("session_start", { reason: "reload" });
  assert.equal(reload.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
});

it("waits for idle before changing identity; no turn or model event reselects the account", async (t) => {
  const { open, state, store } = fixture(t);
  const team = makeOAuthCredential("team");
  await store.write({ version: 1, accounts: { work, team } });
  const h = open({ selection: ["work", work] });
  await h.emit("session_start", { reason: "resume" });
  let ready!: () => void;
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => { ready = resolve; });
  const idle = new Promise<void>((resolve) => { finish = resolve; });
  h.setIdle(false);
  h.ctx.waitForIdle = async () => { ready(); await idle; };
  const pending = choose(h, "team");
  await waiting;
  assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
  assert.equal(state.counts()?.get(key), 1);
  h.setIdle(true);
  finish();
  await pending;
  const count = h.entries.length;
  await h.pi.setModel(model);
  await h.emit("before_agent_start");
  await h.emit("turn_start");
  assert.equal(h.abortCount, 0);
  assert.equal(h.entries.length, count);
  assert.equal(h.runtimeApiKeys.get(model.provider), team.access);
  assert.equal(state.counts()?.has(key), false);
  await h.emit("session_shutdown");
});

it("respects explicit unbinding and never infers an identity for history", async (t) => {
  const { open, store, state, seed } = fixture(t);
  await seed();
  await store.write({ version: 1, accounts: { work } });
  for (const entry of [
    { type: "custom", customType: "pi-codex-selection", data: { version: 1, sessionId: "session-1", account: null } },
    { type: "custom_message" },
    { type: "custom", customType: "pi-codex-selection", data: { version: 1, sessionId: "session-1", account: "work" } },
  ]) {
    const h = open({ initialEntries: [entry] });
    await h.emit("session_start", { reason: "startup" });
    assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    assert.equal(state.counts()?.size, 0);
    await h.emit("session_shutdown");
  }
});

it("fails closed on corrupt occupancy without disabling explicit choices or overwriting the file", async (t) => {
  const { dir, open, store, seed } = fixture(t);
  await seed();
  await store.write({ version: 1, accounts: { work } });
  const path = join(dir, STATE_FILE);
  writeFileSync(path, "broken");
  const h = open();
  await h.emit("session_start");
  assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  assert.match(await choose(h, "work"), /Sessions: \?/);
  assert.equal(h.runtimeApiKeys.get(model.provider), work.access);
  await h.emit("session_shutdown");
  assert.equal(readFileSync(path, "utf8"), "broken");
});

it("blocks initial auto-selection when parentSession, usage history, or foreign/invalid selection entries exist", async (t) => {
  const { open, store, state, seed } = fixture(t);
  await seed();
  await store.write({ version: 1, accounts: { work } });
  for (const reason of ["startup", "new"]) {
    const withoutHeader = open();
    withoutHeader.ctx.sessionManager.getHeader = () => null as any;
    await withoutHeader.emit("session_start", { reason });
    assert.equal(withoutHeader.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    assert.equal(withoutHeader.entries.length, 0);
    assert.equal(state.counts()?.size, 0);
    await withoutHeader.emit("session_shutdown");
    for (const parentSession of ["/tmp/parent.jsonl", ""]) {
      const withParent = open({ parentSession });
      await withParent.emit("session_start", { reason });
      assert.equal(withParent.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
      assert.equal(withParent.entries.length, 0);
      assert.equal(state.counts()?.size, 0);
      await withParent.emit("session_shutdown");
    }
  }
  for (const entry of [
    { type: "usage" },
    { type: "custom", customType: "pi-codex-selection", data: { version: 1, sessionId: "other-session", account: "work", key } },
    { type: "custom", customType: "pi-codex-selection", data: { broken: true } },
    { type: "custom", customType: "pi-codex-selection", data: Object.assign([], { version: 1, sessionId: "session-1", account: "work", key }) },
    { type: "custom", customType: "pi-codex-selection", data: Object.assign([], { version: 1, sessionId: "other-session", account: "work", key }) },
    { type: "custom", customType: "pi-codex-selection", data: Object.assign(Object.create({ sessionId: "session-1" }), { version: 1, account: "work", key }) },
  ]) {
    const h = open({ initialEntries: [entry] });
    await h.emit("session_start", { reason: "startup" });
    assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    assert.equal(h.entries.length, 1);
    assert.equal(state.counts()?.size, 0);
    await h.emit("session_shutdown");
  }
});

it("does not inherit parent-branch selections on fork, preventing silent reversion after an account switch", async (t) => {
  const { open, store, state, seed } = fixture(t);
  const team = makeOAuthCredential("team");
  await seed();
  await seed(quotaKey(team));
  await store.write({ version: 1, accounts: { work, team } });

  // Simulates a parent session that started on "work", switched to "team" later, and was forked at an earlier message
  // so the copied branch still ends on "work" (or contains "team"). Neither may be inherited under the new sessionId.
  const branchEntries = [
    { type: "custom", customType: "pi-codex-selection", data: { version: 1, sessionId: "parent", account: "work", key } },
    { type: "message" },
  ];
  for (const entries of [
    branchEntries,
    [
      ...branchEntries,
      { type: "custom", customType: "pi-codex-selection", data: { version: 1, sessionId: "parent", account: "team", key: quotaKey(team) } },
    ],
    [
      ...branchEntries,
      { type: "custom", customType: "pi-codex-selection", data: { version: 1, sessionId: "parent", account: null } },
    ],
    [
      ...branchEntries,
      { type: "custom", customType: "pi-codex-selection", data: Object.assign([], { version: 1, sessionId: "parent", account: "team", key: quotaKey(team) }) },
    ],
    [],
  ]) {
    const h = open({ sessionId: "fork-1", parentSession: "/tmp/parent.jsonl", initialEntries: entries });
    await h.emit("session_start", { reason: "fork" });
    assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    assert.equal(h.entries.length, entries.length);
    assert.equal(state.counts()?.size, 0);
    assert.match(h.notifications.at(-1)!.message, /\/codex/);
    await h.emit("session_shutdown");
  }

  // Own selection for the forked sessionId still restores normally even with older parent entries present.
  const ownOverride = open({
    sessionId: "fork-own",
    parentSession: "/tmp/parent.jsonl",
    initialEntries: [
      ...branchEntries,
      { type: "custom", customType: "pi-codex-selection", data: { version: 1, sessionId: "fork-own", account: "team", key: quotaKey(team) } },
    ],
  });
  await ownOverride.emit("session_start", { reason: "fork" });
  assert.equal(ownOverride.runtimeApiKeys.get(model.provider), team.access);
  assert.equal(state.counts()?.get(quotaKey(team)), 1);
  await ownOverride.emit("session_shutdown");

  // PI_ACCOUNT still takes priority and does not persist to the forked session.
  process.env.PI_ACCOUNT = "work";
  t.after(() => { delete process.env.PI_ACCOUNT; });
  const envFork = open({ sessionId: "fork-env", parentSession: "/tmp/parent.jsonl", initialEntries: branchEntries });
  await envFork.emit("session_start", { reason: "fork" });
  assert.equal(envFork.runtimeApiKeys.get(model.provider), work.access);
  assert.equal(envFork.entries.length, branchEntries.length);
  await envFork.emit("session_shutdown");
});

it("keeps the latest session-scoped account across /tree and cancels unauthenticated branch summarization with /codex guidance", async (t) => {
  const { open, store, state, seed } = fixture(t);
  const team = makeOAuthCredential("team");
  await seed();
  await seed(quotaKey(team));
  await store.write({ version: 1, accounts: { work, team } });

  const h = open({ sessionId: "tree-1", initialEntries: [{ type: "message" }] });
  await h.emit("session_start", { reason: "resume" });

  // Unauthenticated /tree without summary is allowed.
  const noSummary = await h.emit("session_before_tree", {
    preparation: { userWantsSummary: false, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.equal(noSummary, undefined);

  // Unauthenticated /tree with summary and empty entriesToSummarize is allowed.
  const emptySummary = await h.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [] },
    signal: new AbortController().signal,
  });
  assert.equal(emptySummary, undefined);

  // Unauthenticated /tree with summary and entries is cancelled with /codex guidance.
  const blocked = await h.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.deepEqual(blocked, { cancel: true });
  assert.equal(h.notifications.at(-1)!.message, "Cannot summarize branch: Select a Codex account with /codex.");

  // Non-Codex models are never intercepted.
  const savedModel = h.ctx.model;
  h.ctx.model = h.ctx.modelRegistry.getAll()[1]!;
  const nonCodex = await h.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.equal(nonCodex, undefined);
  h.ctx.model = savedModel;

  // Selecting an account (as if after jumping to root) allows summary and survives reload via getEntries().
  await choose(h, "work");
  const allowed = await h.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.equal(allowed, undefined);
  await choose(h, "team");
  await h.emit("session_shutdown");

  const reloaded = open({ sessionId: "tree-1", initialEntries: h.entries });
  reloaded.ctx.sessionManager.getBranch = () => [];
  await reloaded.emit("session_start", { reason: "reload" });
  assert.equal(reloaded.runtimeApiKeys.get(model.provider), team.access);
  assert.equal(state.counts()?.get(quotaKey(team)), 1);
  await reloaded.emit("session_shutdown");

  // Auth failure (fail-closed) on /tree summary cancels with /codex guidance (both selection error and runtime auth error).
  const failed = open({ sessionId: "tree-2", selection: ["missing", team], initialEntries: [{ type: "message" }] });
  await failed.emit("session_start", { reason: "resume" });
  const failBlocked = await failed.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.deepEqual(failBlocked, { cancel: true });
  assert.match(failed.notifications.at(-1)!.message, /Cannot summarize branch:.*\/codex/);
  await failed.emit("session_shutdown");

  const authFailed = open(
    { sessionId: "tree-3", selection: ["work", work], initialEntries: [{ type: "message" }] },
    createMockCodexAdapter({ toAuth: async () => { throw new Error("boom"); } }),
  );
  await authFailed.emit("session_start", { reason: "resume" });
  const authBlocked = await authFailed.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.deepEqual(authBlocked, { cancel: true });
  assert.match(authFailed.notifications.at(-1)!.message, /Cannot summarize branch:.*failed closed.*\/codex/);
  await authFailed.emit("session_shutdown");

  // PI_ACCOUNT runtime auth failure must not print the account name or secrets.
  process.env.PI_ACCOUNT = "work";
  t.after(() => { delete process.env.PI_ACCOUNT; });
  const envFailed = open(
    { sessionId: "tree-4", initialEntries: [{ type: "message" }] },
    createMockCodexAdapter({ toAuth: async () => { throw new Error("secret"); } }),
  );
  await envFailed.emit("session_start", { reason: "resume" });
  const envBlocked = await envFailed.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.deepEqual(envBlocked, { cancel: true });
  assert.match(envFailed.notifications.at(-1)!.message, /PI_ACCOUNT failed closed/);
  await envFailed.emit("session_shutdown");
  delete process.env.PI_ACCOUNT;

  // Invalid PI_ACCOUNT (environmentError) cancels branch summarization without calling toAuth.
  let envErrorAuthCalls = 0;
  process.env.PI_ACCOUNT = "bad account";
  t.after(() => { delete process.env.PI_ACCOUNT; });
  const envInvalid = open(
    { sessionId: "tree-env-invalid", initialEntries: [{ type: "message" }] },
    createMockCodexAdapter({ toAuth: async (cred) => { envErrorAuthCalls += 1; return { apiKey: cred.access }; } }),
  );
  await envInvalid.emit("session_start", { reason: "resume" });
  const envInvalidBlocked = await envInvalid.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.deepEqual(envInvalidBlocked, { cancel: true });
  assert.match(envInvalid.notifications.at(-1)!.message, /Cannot summarize branch: PI_ACCOUNT must name a saved account/);
  assert.equal(envErrorAuthCalls, 0);
  await envInvalid.emit("session_shutdown");
  delete process.env.PI_ACCOUNT;

  // Busy seat selection error (owner.error) cancels branch summarization without triggering toAuth.
  let busyAuthCalls = 0;
  assert.ok(state.set(key, true));
  const busy = open(
    { sessionId: "tree-busy", selection: ["work", work], initialEntries: [{ type: "message" }] },
    createMockCodexAdapter({ toAuth: async (cred) => { busyAuthCalls += 1; return { apiKey: cred.access }; } }),
  );
  await busy.emit("session_start", { reason: "resume" });
  const busyBlocked = await busy.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  assert.deepEqual(busyBlocked, { cancel: true });
  assert.match(busy.notifications.at(-1)!.message, /Cannot summarize branch:.*\/codex/);
  assert.equal(busyAuthCalls, 0);
  await busy.emit("session_shutdown");
  state.set();

  // TUI startup race: summary requested while syncStartup is still painting cache joins startupCodex instead of falsely cancelling.
  let releaseStatusRead!: () => void;
  let statusReadStarted!: () => void;
  const started = new Promise<void>((resolve) => { statusReadStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseStatusRead = resolve; });
  const raceCache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const raceStore = new AccountStore(new InMemoryAccountStorageBackend());
  await raceStore.write({ version: 1, accounts: { work } });
  const origReadForStatus = raceCache.readForStatus.bind(raceCache);
  t.mock.method(raceCache, "readForStatus", async (signal: AbortSignal) => {
    statusReadStarted();
    await gate;
    return origReadForStatus(signal);
  });
  const raceDir = makeTempDir();
  t.after(raceDir.cleanup);
  const tui = createMockPiHarness({ initialModel: model, mode: "tui", sessionId: "tree-race", selection: ["work", work], initialEntries: [{ type: "message" }] });
  piCodexExtension(tui.pi as any, {
    store: raceStore, agentDir: raceDir.dir, provider: createMockCodexAdapter(),
    bindRetryDelaysMs: [], cacheStore: raceCache,
  });
  await tui.emit("session_start", { reason: "resume" });
  await started;
  const raceResult = await tui.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: new AbortController().signal,
  });
  releaseStatusRead();
  assert.equal(raceResult, undefined);
  assert.equal(tui.runtimeApiKeys.get(model.provider), work.access);
  await tui.emit("session_shutdown");

  // Aborting event.signal while pending startupCodex is in flight returns promptly without cancelling the shared startup sync.
  const pendingAbort = new AbortController();
  let releaseAuth!: () => void;
  let authStarted!: () => void;
  const pendingAuthStarted = new Promise<void>((resolve) => { authStarted = resolve; });
  const authGate = new Promise<void>((resolve) => { releaseAuth = resolve; });
  const pendingStore = new AccountStore(new InMemoryAccountStorageBackend());
  await pendingStore.write({ version: 1, accounts: { work } });
  const pendingDir = makeTempDir();
  t.after(pendingDir.cleanup);
  const pendingTree = createMockPiHarness({ initialModel: model, mode: "tui", sessionId: "tree-pending-abort", selection: ["work", work], initialEntries: [{ type: "message" }] });
  piCodexExtension(pendingTree.pi as any, {
    store: pendingStore, agentDir: pendingDir.dir,
    provider: createMockCodexAdapter({ toAuth: async (cred) => { authStarted(); await authGate; return { apiKey: cred.access }; } }),
    bindRetryDelaysMs: [], cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
  });
  await pendingTree.emit("session_start", { reason: "resume" });
  await pendingAuthStarted;
  const pendingTreePromise = pendingTree.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: pendingAbort.signal,
  });
  pendingAbort.abort();
  assert.equal(await pendingTreePromise, undefined);
  assert.equal(pendingTree.notifications.length, 0);
  releaseAuth();
  await pendingTree.emit("session_shutdown");

  // Aborting event.signal while owner.ready is pending returns promptly without cancelling or notifying.
  const abortController = new AbortController();
  const slowStore = new AccountStore(new InMemoryAccountStorageBackend());
  await slowStore.write({ version: 1, accounts: { work } });
  let releaseRead!: () => void;
  let readStarted!: () => void;
  const storeStarted = new Promise<void>((resolve) => { readStarted = resolve; });
  const storeGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const realReadAsync = slowStore.readAsync.bind(slowStore);
  t.mock.method(slowStore, "readAsync", async (signal?: AbortSignal) => {
    readStarted();
    await storeGate;
    return realReadAsync(signal);
  });
  const slowDir = makeTempDir();
  t.after(slowDir.cleanup);
  const abortedTree = createMockPiHarness({ initialModel: model, mode: "tui", sessionId: "tree-abort", selection: ["work", work], initialEntries: [{ type: "message" }] });
  piCodexExtension(abortedTree.pi as any, {
    store: slowStore, agentDir: slowDir.dir, provider: createMockCodexAdapter(),
    bindRetryDelaysMs: [], cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
  });
  await abortedTree.emit("session_start", { reason: "resume" });
  await storeStarted;
  const beforeTreePromise = abortedTree.emit("session_before_tree", {
    preparation: { userWantsSummary: true, entriesToSummarize: [{ type: "message" }] },
    signal: abortController.signal,
  });
  abortController.abort();
  assert.equal(await beforeTreePromise, undefined);
  assert.equal(abortedTree.notifications.length, 0);
  releaseRead();
  await abortedTree.emit("session_shutdown");
});
