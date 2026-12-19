import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import piCodexExtension from "../src/index.ts";
import { CODEX_STATUS_KEY } from "../src/ui/footer.ts";
import { AccountStore } from "../src/accounts/store.ts";
import { panelAccounts } from "../src/ui/panel.ts";
import { normalizeCodexBackendPayload, quotaKey } from "../src/quota/client.ts";
import { FAIL_CLOSED_API_KEY, RuntimeAuthCoordinator } from "../src/accounts/auth.ts";
import { UsageCacheStore } from "../src/quota/store.ts";
import {
  createMockCodexAdapter,
  createMockPiHarness,
  makeCodexUsagePayload,
  makeJwtAccessToken,
  makeOAuthCredential,
  makeTempDir,
  codexModel as model,
  otherModel,
  InMemoryAccountStorageBackend,
} from "./test-helpers.ts";

afterEach(() => { delete process.env.PI_ACCOUNT; });

describe("Startup, authentication and account selection", () => {
  it("auto-binds default Codex model & thinking level on empty startup without model_select deadlock or usage HTTP", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const cred = makeOAuthCredential("acc-codex6");
    await store.write({
      version: 1,
      accounts: { codex6: cred },
    });

    const now = Date.now();
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    await cacheStore.recordSuccess({
      accountKey: quotaKey(cred),
      report: normalizeCodexBackendPayload(makeCodexUsagePayload(), now),
      fetchedAt: now,
    });

    let fetchCalls = 0;
    const harness = createMockPiHarness({
      mode: "rpc",
      settings: { defaultProvider: "openai-codex", defaultModel: "gpt-6.2-sol", defaultThinkingLevel: "high" },
    });
    const adapter = createMockCodexAdapter();

    piCodexExtension(harness.pi as any, {
      store,
      cacheStore,
      provider: adapter,
      now: () => now,
      fetchFn: async () => {
        fetchCalls += 1;
        throw new Error("Startup must NOT perform usage HTTP requests");
      },
    });

    await harness.emit("session_start");

    assert.equal(fetchCalls, 0, "Startup must make zero usage HTTP requests");
    assert.equal(harness.setModelCalls.length, 1);
    assert.equal(harness.setModelCalls[0]?.id, "gpt-6.2-sol");
    assert.deepEqual(harness.thinkingLevels, ["high"]);
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), cred.access);
    const status = harness.lastStatus(CODEX_STATUS_KEY);
    assert.ok(status?.startsWith("codex6 · 5h 82%"), `Expected merged statusline, got: ${status}`);
    assert.ok(status?.includes("7d 64%"), `Expected 7d remaining in statusline, got: ${status}`);
  });

  it("retries auto-bind when the default model appears in the registry shortly after session_start, and warns with a reason when it never does", async () => {
    const settings = { defaultProvider: "openai-codex", defaultModel: "late-model", defaultThinkingLevel: "high" };
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const codex6 = makeOAuthCredential("acc-late");
    await store.write({ version: 1, accounts: { codex6 } });

    const lateModel = { ...model, id: "late-model", name: "Late" };
    const harness = createMockPiHarness({ mode: "rpc", settings, selection: ["codex6", codex6] });
    const realFind = harness.ctx.modelRegistry.find;
    let findCalls = 0;
    harness.ctx.modelRegistry.find = (provider: string, id: string) => {
      findCalls += 1;
      if (id === "late-model") return findCalls >= 3 ? lateModel : undefined;
      return realFind(provider, id);
    };
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter(),
      bindRetryDelaysMs: [5, 5, 5],
    });
    await harness.emit("session_start");
    assert.equal(harness.setModelCalls[0]?.id, "late-model");
    assert.deepEqual(harness.thinkingLevels, ["high"]);

    await harness.emit("session_shutdown");
    const harness2 = createMockPiHarness({ mode: "rpc", settings, selection: ["codex6", codex6] });
    harness2.ctx.modelRegistry.find = () => undefined;
    piCodexExtension(harness2.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter(),
      bindRetryDelaysMs: [2, 2],
    });
    await harness2.emit("session_start");
    assert.equal(harness2.setModelCalls.length, 0);
    assert.ok(
      harness2.notifications.some((n) => /Could not auto-select the default Codex model: .*not in Pi's model registry/.test(n.message)),
    );
  });

  it("ignores untrusted project settings and prefers Pi's effective settings over disk", async (t) => {
    const tmp = makeTempDir();
    t.after(tmp.cleanup);
    mkdirSync(join(tmp.dir, ".pi"));
    const settings = { defaultProvider: "openai-codex", defaultModel: "gpt-6.2-sol", defaultThinkingLevel: "high" };
    writeFileSync(join(tmp.dir, ".pi", "settings.json"), JSON.stringify(settings));
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const work = makeOAuthCredential("a");
    await store.write({ version: 1, accounts: { work } });
    for (const effective of [false, true]) {
      const h = createMockPiHarness({ mode: "rpc", cwd: tmp.dir, selection: ["work", work],
        settings: effective ? { ...settings, defaultThinkingLevel: "low" } : {} });
      piCodexExtension(h.pi as any, { store, cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
        provider: createMockCodexAdapter(), agentDir: tmp.dir, bindRetryDelaysMs: [] });
      await h.emit("session_start");
      assert.equal(h.setModelCalls.length, effective ? 1 : 0);
      assert.deepEqual(h.thinkingLevels, effective ? ["low"] : []);
      await h.emit("session_shutdown");
    }
  });

  it("checks model, resolved and OAuth-supplied endpoints before applying credentials", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const work = makeOAuthCredential("test");
    await store.write({ version: 1, accounts: { work } });
    const proxy = "https://example.invalid";
    for (const route of ["model", "transport", "resolved", "auth", "header", "token"]) {
      const h = createMockPiHarness();
      h.ctx.model = h.ctx.modelRegistry.getAll()[0];
      if (route === "model") h.ctx.model = { ...h.ctx.model!, baseUrl: proxy };
      if (route === "transport") h.ctx.model = { ...h.ctx.model!, api: "openai-responses" };
      const resolve = h.ctx.modelRegistry.getApiKeyAndHeaders;
      if (route === "resolved") h.ctx.modelRegistry.getApiKeyAndHeaders = async (model) => ({ ...await resolve(model), baseUrl: proxy });
      if (route === "header") h.ctx.modelRegistry.getApiKeyAndHeaders = async (model) => ({
        ...await resolve(model), headers: { Authorization: "Bearer conflicting" },
      });
      const writes: string[] = [];
      const apply = h.ctx.modelRegistry.runtime.setRuntimeApiKey;
      h.ctx.modelRegistry.runtime.setRuntimeApiKey = (id, key) => { writes.push(key); apply(id, key); };
      const adapter = createMockCodexAdapter({ toAuth: async (cred) => ({
        apiKey: route === "token" ? "other" : cred.access, ...(route === "auth" ? { baseUrl: proxy } : {}),
      }) });
      const coordinator = new RuntimeAuthCoordinator(adapter);
      assert.equal((await coordinator.ensureActive(h.ctx as any, store, "work")).status, "error");
      assert.ok(writes.every((key) => key === FAIL_CLOSED_API_KEY));
      assert.equal(h.runtimeApiKeys.get("openai-codex"), FAIL_CLOSED_API_KEY);
    }
  });

  it("checks the applied headers and token together, rejecting missing, duplicate or undeleted headers", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const work = makeOAuthCredential("work");
    await store.write({ version: 1, accounts: { work } });
    const adapter = createMockCodexAdapter({ toAuth: async () => ({
      apiKey: work.access, headers: { "X-Test": "ok", "X-Remove": null },
    }) });
    const valid = { "x-test": "ok" };
    for (const headers of [valid, {}, { ...valid, "X-Test": "ok" }, { ...valid, "x-remove": "unexpected" }]) {
      const h = createMockPiHarness({ initialModel: model });
      const resolve = h.ctx.modelRegistry.getApiKeyAndHeaders;
      h.ctx.modelRegistry.getApiKeyAndHeaders = async (m) => ({ ...await resolve(m), headers });
      const result = await new RuntimeAuthCoordinator(adapter).ensureActive(h.ctx as any, store, "work");
      assert.equal(result.status, headers === valid ? "active" : "error");
      assert.equal(h.runtimeApiKeys.get(model.provider), headers === valid ? work.access : FAIL_CLOSED_API_KEY);
    }
  });

  it("rejects missing or mismatched JWT identity before activating a named login", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    for (const work of [makeOAuthCredential("work", { access: "opaque" }), makeOAuthCredential("work", { accountId: "other" })]) {
      await store.write({ version: 1, accounts: { work } });
      const h = createMockPiHarness({ initialModel: model });
      const coordinator = new RuntimeAuthCoordinator(createMockCodexAdapter());
      assert.equal((await coordinator.ensureActive(h.ctx as any, store, "work")).status, "error");
      assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
    }
  });

  it("fails closed when the Pi runtime bridge is unavailable", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    await store.write({ version: 1, accounts: { work: makeOAuthCredential("test") } });
    const h = createMockPiHarness();
    Reflect.deleteProperty(h.ctx.modelRegistry, "runtime");
    const coordinator = new RuntimeAuthCoordinator(createMockCodexAdapter());
    assert.equal((await coordinator.ensureActive(h.ctx as any, store, "work")).status, "error");
    assert.equal(h.runtimeApiKeys.size, 0);
  });

  for (const cooperative of [true, false]) {
    it(`bounds OAuth refresh when the provider ${cooperative ? "honors" : "ignores"} cancellation`, async () => {
      const store = new AccountStore(new InMemoryAccountStorageBackend());
      const work = makeOAuthCredential("work", { expires: 0 });
      await store.write({ version: 1, accounts: { work } });
      const provider = createMockCodexAdapter({
        refresh: (_, signal) => new Promise((_, reject) => {
          if (cooperative) signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      });
      const h = createMockPiHarness({ selection: ["work", work], initialModel: model, mode: "rpc" });
      piCodexExtension(h.pi as any, {
        store, provider, oauthRefreshTimeoutMs: 40, cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      });
      const start = Date.now();
      await h.emit("session_start");
      assert.ok(Date.now() - start < 1_000);
      assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
      assert.equal(h.lastStatus(), "work [auth error]");
      await h.emit("session_shutdown");
    });
  }

  it("does not publish or rewrite an expired login on refresh rejection without an error object", async (t) => {
    const backend = new InMemoryAccountStorageBackend();
    const store = new AccountStore(backend);
    const work = makeOAuthCredential("work", { expires: 0 });
    await store.write({ version: 1, accounts: { work } });
    const original = backend.value;
    const writes = t.mock.fn();
    Object.defineProperty(backend, "value", { get: () => original, set: writes });
    const toAuth = t.mock.fn(async () => ({ apiKey: work.access }));
    const auth = new RuntimeAuthCoordinator(createMockCodexAdapter({ refresh: () => Promise.reject(), toAuth }));
    const h = createMockPiHarness({ initialModel: model });
    assert.equal((await auth.ensureActive(h.ctx as any, store, "work")).status, "error");
    assert.equal(toAuth.mock.callCount(), 0);
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(h.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  });

  it("publishes only the verified login identity and ignores a cancelled activation", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const work = makeOAuthCredential("work");
    await store.write({ version: 1, accounts: { work } });
    const auth = new RuntimeAuthCoordinator(createMockCodexAdapter());
    const { ctx, runtimeApiKeys } = createMockPiHarness({ initialModel: model });
    const result = await auth.ensureActive(ctx as any, store, "work");
    auth.commitActiveCredential(ctx as any, result, auth.getAppliedAuthIdentity(ctx as any, result));
    const cancelled = await auth.ensureActive(ctx as any, store, "work", Date.now(), AbortSignal.abort());
    assert.equal(cancelled.status, "inactive");
    assert.equal(runtimeApiKeys.get(model.provider), work.access);
    assert.deepEqual(auth.getActiveVerifiedCredential(ctx as any), { accountName: "work", access: work.access, key: quotaKey(work) });
    await auth.clear(ctx as any);
  });

  it("prevents stale concurrent syncCodex from overwriting newer active state with inactive", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const credA = makeOAuthCredential("acc-a");
    await store.write({
      version: 1,
      accounts: { a: credA },
    });

    let callCount = 0;
    let releaseFirstToAuth!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });

    const adapter = createMockCodexAdapter({
      toAuth: async (cred) => {
        callCount += 1;
        if (callCount === 1) {
          markFirstStarted();
          await new Promise<void>((resolve) => {
            releaseFirstToAuth = resolve;
          });
        }
        return { apiKey: cred.access };
      },
    });

    const harness = createMockPiHarness({ initialModel: model, mode: "tui", selection: ["a", credA] });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: adapter,
    });

    await harness.emit("session_start");
    await firstStarted;

    const secondSync = harness.emit("model_select", { model });
    await secondSync;

    releaseFirstToAuth();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(harness.runtimeApiKeys.get("openai-codex"), credA.access);
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), "a");
  });

  it("enforces before_agent_start -> turn_start fail-closed abort chain on missing account", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    await store.write({
      version: 1,
      accounts: {},
    });

    const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["missing-account", makeOAuthCredential("missing")] });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter(),
    });

    await harness.emit("session_start");
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), FAIL_CLOSED_API_KEY);
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), undefined);
    assert.match(harness.notifications.at(-1)!.message, /unavailable/);

    await harness.emit("before_agent_start");
    await harness.emit("turn_start");
    assert.equal(harness.abortCount, 1, "turn_start must abort when before_agent_start failed closed");
  });

  it("Esc cancellation (beforeRequest && signal.aborted) NEVER triggers fail-closed or [auth error]", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const initialCred = makeOAuthCredential("acc-esc", { expires: Date.now() + 3_600_000 });
    await store.write({
      version: 1,
      accounts: { "esc-acc": initialCred },
    });

    let refreshGate!: () => void;
    let refreshCalled!: () => void;
    const onRefreshCalled = new Promise<void>((r) => {
      refreshCalled = r;
    });

    const adapter = createMockCodexAdapter({
      refresh: (_cred, signal) =>
        new Promise((resolve, reject) => {
          refreshCalled();
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted by user Esc", "AbortError")),
            { once: true },
          );
          refreshGate = () => resolve(makeOAuthCredential("acc-esc", { access: makeJwtAccessToken("acc-esc", "new") }));
        }),
    });

    let currentTime = Date.now();
    const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["esc-acc", initialCred] });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: adapter,
      now: () => currentTime,
    });

    await harness.emit("session_start");
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), initialCred.access);
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), "esc-acc");

    currentTime = initialCred.expires + 1_000;
    const escController = new AbortController();
    harness.ctx.signal = escController.signal;

    const runPromise = harness.emit("before_agent_start");
    await onRefreshCalled;
    escController.abort(new DOMException("User pressed Esc", "AbortError"));
    await runPromise;
    void refreshGate;

    assert.notEqual(harness.runtimeApiKeys.get("openai-codex"), FAIL_CLOSED_API_KEY);
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), initialCred.access);
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), "esc-acc");
    assert.equal(harness.abortCount, 0);
  });

  it("enforces PI_ACCOUNT across startup, switch block, login, and remove", async () => {
    process.env.PI_ACCOUNT = "ci-bot";
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const ciCred = makeOAuthCredential("acc-ci");
    const otherCred = makeOAuthCredential("acc-other");
    await store.write({
      version: 1,
      accounts: { "ci-bot": ciCred, other: otherCred },
    });

    const harness = createMockPiHarness({ initialModel: model, mode: "rpc" });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter(),
    });

    await harness.emit("session_start");
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), ciCred.access);
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), "PI_ACCOUNT");

    await store.update((data) => {
      const next = { ...data.accounts };
      delete next["ci-bot"];
      return { ...data, accounts: next };
    });
    await harness.emit("before_agent_start");
    await harness.emit("turn_start");
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), FAIL_CLOSED_API_KEY);
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), "PI_ACCOUNT [auth error]");
    assert.equal(harness.abortCount, 1);
  });

  it("sorts by name regardless of active account and treats default as an ordinary name", () => {
    const rows = panelAccounts(["work", "default", "team"], "team", new Map([["key:work", 2]]), new Set(), (name) => `key:${name}`);
    assert.deepEqual(rows.map((row) => row.name), ["default", "team", "work"]);
    assert.deepEqual(rows.filter((row) => row.active).map((row) => row.name), ["team"]);
    assert.deepEqual(rows.filter((row) => row.sessions === 2).map((row) => row.name), ["work"]);
  });

  it("rolls back RuntimeProviderOverlay on registerProvider throw and detects external modification", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const cred = makeOAuthCredential("acc-overlay");
    await store.write({ version: 1, accounts: { overlay: cred } });

    let shouldThrowOnRegister = true;
    const harness = createMockPiHarness();
    const initialConfig = { baseUrl: "https://chatgpt.com/backend-api", apiKey: "previous-key" };
    harness.registeredProviders.set("openai-codex", initialConfig);

    const origRegister = harness.ctx.modelRegistry.registerProvider;
    harness.ctx.modelRegistry.registerProvider = (providerId: string, config: Record<string, unknown>) => {
      if (shouldThrowOnRegister && config.apiKey === FAIL_CLOSED_API_KEY) {
        shouldThrowOnRegister = false;
        throw new Error("simulated registerProvider failure");
      }
      origRegister(providerId, config);
    };

    const coordinator = new RuntimeAuthCoordinator(createMockCodexAdapter());
    const res1 = await coordinator.ensureActive(harness.ctx as any, store, "overlay");
    assert.equal(res1.status, "error");
    // Rollback restored initialConfig before failClosed retry ran (which then succeeded on second register)
    assert.ok(harness.registeredProviders.has("openai-codex"));

    // Now succeed cleanly, then mutate provider config externally and verify shallowConfigEqual detects it
    const res2 = await coordinator.ensureActive(harness.ctx as any, store, "overlay");
    assert.equal(res2.status, "active");
    harness.registeredProviders.set("openai-codex", { apiKey: "externally-tampered" });
    const res3 = await coordinator.ensureActive(harness.ctx as any, store, "overlay");
    assert.equal(res3.status, "error");
    assert.match(res3.message, /provider configuration changed/i);
  });

  it("hides Codex models older than 6.2 from the registered provider while an account is active", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    await store.write({ version: 1, accounts: { work: makeOAuthCredential("acc-hide") } });
    const mk = (id: string) => ({
      id,
      name: id,
      provider: "openai-codex",
      api: "openai-codex-responses",
      baseUrl: "https://chatgpt.com/backend-api",
    });
    const harness = createMockPiHarness({
      models: [
        mk("gpt-5.6-sol"),
        mk("gpt-6-astra"),
        mk("gpt-6.1-terra"),
        mk("gpt-6.1"),
        mk("gpt-6.2"),
        mk("gpt-6.2-sol"),
        mk("gpt-6.3-astra"),
        mk("gpt-10-sol"),
        mk("codex-mini-latest"),
      ],
    });
    const coordinator = new RuntimeAuthCoordinator(createMockCodexAdapter());
    const result = await coordinator.ensureActive(harness.ctx as any, store, "work");
    assert.equal(result.status, "active");
    const registered = harness.registeredProviders.get("openai-codex") as { models: Array<{ id: string }> };
    assert.deepEqual(
      registered.models.map((m) => m.id),
      ["gpt-6.2", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-10-sol", "codex-mini-latest"],
    );
  });

  it("clears runtime auth, overlay, and status bar on session_shutdown and hides status on non-Codex model", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const cred = makeOAuthCredential("acc-clean");
    await store.write({ version: 1, accounts: { clean: cred } });

    const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["clean", cred] });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter(),
    });

    await harness.emit("session_start");
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), "clean");

    harness.ctx.model = otherModel;
    await harness.emit("model_select", { model: otherModel });
    assert.equal(harness.lastStatus(CODEX_STATUS_KEY), undefined);

    await harness.emit("session_shutdown");
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), undefined);
    assert.equal(harness.registeredProviders.has("openai-codex"), false);
  });
});
