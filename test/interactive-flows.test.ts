import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import piCodexExtension from "../src/index.ts";
import { AccountStore } from "../src/accounts/store.ts";
import { loginWithOAuthUI, NativeOAuthLoginFlow } from "../src/accounts/oauth.ts";
import { UsageCacheStore } from "../src/quota/store.ts";
import { CodexHttpError, quotaKey } from "../src/quota/client.ts";
import {
  createMockCodexAdapter,
  createMockPiHarness,
  makeCodexUsagePayload,
  makeJsonResponse,
  makeJwtAccessToken,
  makeOAuthCredential,
  codexModel as model,
  InMemoryAccountStorageBackend,
} from "./test-helpers.ts";

afterEach(() => { delete process.env.PI_ACCOUNT; });

async function rpc(harness: ReturnType<typeof createMockPiHarness>, ...steps: string[]) {
  const titles: string[] = [];
  harness.ctx.ui.select = async (title, options) => {
    titles.push(title);
    const step = steps.shift();
    if (!step) return;
    const option = options.find((label) => label.includes(step));
    assert.ok(option, `Missing ${step} in ${options}`);
    return option;
  };
  await harness.commands.get("codex")!.handler("", harness.ctx);
  assert.equal(steps.length, 0);
  return titles.join("\n");
}

async function accountFixture(options: {
  delay?: (ms: number) => Promise<void>;
  now?: () => number;
  login?: () => Promise<ReturnType<typeof makeOAuthCredential>>;
  outcome?: string;
  resetList?: () => Response;
} = {}) {
  const work = makeOAuthCredential("old");
  const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["work", work] });
  const backend = new InMemoryAccountStorageBackend();
  const store = new AccountStore(backend);
  const other = new AccountStore(backend);
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const requests: string[] = [];
  await store.write({ version: 1, accounts: {
    work, backup: makeOAuthCredential("other"),
  } });
  piCodexExtension(harness.pi as any, {
    store, cacheStore: cache, provider: createMockCodexAdapter({ login: options.login }),
    now: options.now, delay: options.delay ?? (async () => {}),
    fetchFn: async (url, init) => {
      const path = String(url).split("/").at(-1);
      requests.push(`${path}:${new Headers(init?.headers).get("chatgpt-account-id")}`);
      if (path === "consume") return makeJsonResponse({ code: options.outcome ?? "reset" });
      if (path === "rate-limit-reset-credits") return options.resetList?.() ?? makeJsonResponse({ available_count: 1 });
      return makeJsonResponse(makeCodexUsagePayload());
    },
  });
  await harness.emit("session_start");
  const replace = async (name: string, id: string, expires?: number) => {
    const credential = makeOAuthCredential(id, expires === undefined ? {} : { expires });
    await other.update((state) => ({ ...state, accounts: { ...state.accounts, [name]: credential } }));
  };
  return { harness, store, cache, requests, replace };
}

describe("Interactive /codex and NativeOAuthLoginFlow invariants", () => {
  it("isolates same-name replacements, including credits, consumption and manual cooldown", async () => {
    const { harness, cache, requests } = await accountFixture({ login: async () => makeOAuthCredential("new") });
    await rpc(harness, "work", "Refresh usage");
    const oldKey = quotaKey(makeOAuthCredential("old"));
    await cache.recordConsumption(oldKey);
    harness.ctx.ui.input = async () => "work";
    assert.match(await rpc(harness, "Add account", "work"), /No cached/);
    assert.equal(harness.lastStatus(), "work");
    await rpc(harness, "work", "Refresh usage");
    assert.deepEqual(requests, ["usage:old", "usage:new"]);
    const snapshot = await cache.readAsync();
    assert.ok(snapshot.activity?.[oldKey]);
    assert.equal(Object.keys(snapshot.accounts).length, 2);
    assert.equal(quotaKey(makeOAuthCredential("old", { access: makeJwtAccessToken("old", "rotated") })), oldKey);
    assert.doesNotMatch(JSON.stringify(snapshot), /refresh-old|\bwork\b|user-old/);
    await harness.emit("session_shutdown");
  });

  it("leaves the existing account intact when OAuth returns an unverifiable login", async () => {
    const { harness, store } = await accountFixture({ login: async () => makeOAuthCredential("new", { access: "opaque" }) });
    harness.ctx.ui.input = async () => "work";
    await rpc(harness, "Add account");
    assert.match(harness.notifications.at(-1)!.message, /valid account ID/);
    assert.equal((await store.readAsync()).accounts.work.accountId, "old");
    await harness.emit("session_shutdown");
  });

  it("does not remove or overwrite replacements made while confirming or logging in", async () => {
    const fixture = await accountFixture({ login: async () => {
      await fixture.replace("work", "concurrent");
      return makeOAuthCredential("mine");
    } });
    const { harness, store, replace } = fixture;
    harness.ctx.ui.confirm = async () => { await replace("backup", "another"); return true; };
    assert.match(await rpc(harness, "backup", "Remove account"), /changed in another process/);
    assert.equal((await store.readAsync()).accounts.backup.accountId, "another");
    harness.ctx.ui.confirm = async () => true;
    harness.ctx.ui.input = async () => "work";
    await rpc(harness, "Add account");
    assert.equal((await store.readAsync()).accounts.work.accountId, "concurrent");
    assert.match(harness.notifications.at(-1)!.message, /changed in another process/);
    await harness.emit("session_shutdown");
  });

  it("cancels redemption if another writer replaces the account or records backoff during confirmation", async () => {
    for (const change of ["replace", "backoff"]) {
      const { harness, replace, cache, requests } = await accountFixture();
      harness.ctx.ui.confirm = async () => {
        if (change === "replace") await replace("work", "new");
        else await cache.recordFailure({ now: Date.now(), error: new CodexHttpError("429", { kind: "rate_limit" }) });
        return true;
      };
      await rpc(harness, "work", "Refresh usage", "work", "Redeem reset credit");
      if (change === "backoff") await rpc(harness, "work", "Redeem reset credit");
      assert.deepEqual(requests, ["usage:old", "rate-limit-reset-credits:old"]);
      assert.match(harness.notifications.at(-1)!.message, /changed in another process|Rate limited/);
      await harness.emit("session_shutdown");
    }
  });

  it("only an actual reset may issue an immediate second quota GET", async (t) => {
    for (const outcome of ["nothing_to_reset", "no_credit", "already_redeemed", "reset"]) {
      const { harness, requests, cache } = await accountFixture({ outcome });
      const interrupt = t.mock.method(cache, "interruptCapacity");
      await rpc(harness, "work", "Refresh usage", "work", "Redeem reset credit");
      assert.equal(interrupt.mock.callCount(), outcome === "reset" || outcome === "already_redeemed" ? 1 : 0);
      assert.equal(requests.filter((path) => path === "usage:old").length, outcome === "reset" ? 2 : 1);
      await harness.emit("session_shutdown");
    }
  });

  it("rechecks inactive credentials after Refresh all's pause without refreshing OAuth", async () => {
    for (const change of ["expiry", "replacement"]) {
      let now = Date.now();
      const fixture = await accountFixture({ now: () => now, delay: async (ms) => {
        now += ms;
        if (change === "replacement") await fixture.replace("backup", "replaced");
      } });
      if (change === "expiry") await fixture.replace("backup", "other", now + 3000);
      const titles = await rpc(fixture.harness, "Refresh all");
      assert.match(titles, /1 updated · 0 cached · 1 skipped/);
      assert.deepEqual(fixture.requests, ["usage:old"]);
      await fixture.harness.emit("session_shutdown");
    }
  });

  it("fails closed with an empty account store even with runtime credentials", async () => {
    const harness = createMockPiHarness({ initialModel: model, mode: "rpc" });
    const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
    const requests: string[] = [];
    harness.runtimeApiKeys.set(model.provider, "dummy-key");
    piCodexExtension(harness.pi as any, {
      store: new AccountStore(new InMemoryAccountStorageBackend()), cacheStore: cache,
      provider: createMockCodexAdapter(), delay: async () => {},
      fetchFn: async (_, init) => {
        requests.push(new Headers(init?.headers).get("chatgpt-account-id")!);
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });
    await cache.recordConsumption(quotaKey(makeOAuthCredential("unselected")));
    await harness.emit("session_start");
    await harness.emit("before_agent_start");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(requests, []);
    await harness.emit("turn_start");
    assert.equal(harness.abortCount, 1);
    assert.notEqual(harness.runtimeApiKeys.get(model.provider), "dummy-key");
    assert.equal(harness.lastStatus(), undefined);
    harness.ctx.ui.select = async (_, options) => {
      assert.deepEqual(options, ["Add account"]);
      return undefined;
    };
    await harness.commands.get("codex")!.handler("", harness.ctx);
    await harness.emit("session_shutdown");
  });
  it("NativeOAuthLoginFlow forwards focus, propagates cancellation error without triggering a second login, and disposes cleanly", async () => {
    let loginCalls = 0;
    const adapter = createMockCodexAdapter({
      login: async (interaction) => {
        loginCalls += 1;
        return new Promise((_resolve, reject) => {
          interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
        });
      },
    });

    const tui = { requestRender: () => {} };
    let finished: unknown;
    const ownerAbort = new AbortController();
    const flow = new NativeOAuthLoginFlow(tui as any, adapter, {}, ownerAbort.signal, (res) => {
      finished = res;
    });
    flow.focused = true;
    assert.equal(flow.focused, true);
    flow.start();
    flow.dispose();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(loginCalls, 1, "Cancellation must never trigger a second login");
    assert.equal((finished as { ok: boolean }).ok, false);

    let tuiLoginCalls = 0;
    const adapter2 = createMockCodexAdapter({
      login: async () => {
        tuiLoginCalls += 1;
        throw new Error("OAuth browser aborted");
      },
    });
    const harness = createMockPiHarness({ mode: "tui" });
    harness.ctx.ui.custom = async (factory) => new Promise((resolve) => factory(tui, {}, {}, resolve));
    await assert.rejects(
      () => loginWithOAuthUI(harness.ctx as any, adapter2, new AbortController().signal),
      /OAuth browser aborted/,
    );
    assert.equal(tuiLoginCalls, 1);
  });

  it("switches via RPC and keeps PI_ACCOUNT pinned during login and removal", async () => {
    const { store, harness } = await accountFixture();
    const { work, backup } = (await store.readAsync()).accounts;
    assert.equal(harness.runtimeApiKeys.get(model.provider), work.access);
    await rpc(harness, "backup", "Switch account");
    assert.equal(harness.runtimeApiKeys.get(model.provider), backup.access);
    await harness.emit("session_shutdown");

    process.env.PI_ACCOUNT = "work";
    const harnessEnv = createMockPiHarness({ initialModel: model, mode: "rpc" });
    const loggedInCred = makeOAuthCredential("acc-newlogin");
    piCodexExtension(harnessEnv.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter({
        login: async () => loggedInCred,
      }),
    });
    await harnessEnv.emit("session_start");
    assert.equal(harnessEnv.runtimeApiKeys.get(model.provider), work.access);

    harnessEnv.ctx.ui.input = async () => "extra";
    await rpc(harnessEnv, "Add account");

    const afterLogin = await store.readAsync();
    assert.ok(afterLogin.accounts.extra, "extra account should be saved");
    assert.equal(harnessEnv.runtimeApiKeys.get(model.provider), work.access, "PI_ACCOUNT must stay in control");

    harnessEnv.ctx.ui.confirm = async () => false;
    await rpc(harnessEnv, "extra", "Remove account");
    assert.ok((await store.readAsync()).accounts.extra);
    harnessEnv.ctx.ui.confirm = async () => true;
    await rpc(harnessEnv, "extra", "Remove account");
    const afterRemove = await store.readAsync();
    assert.equal(afterRemove.accounts.extra, undefined);
    assert.equal(harnessEnv.runtimeApiKeys.get(model.provider), work.access);
    await harnessEnv.emit("session_shutdown");
  });

  it("syncs active OAuth before Refresh all and never refreshes expired inactive accounts", async () => {
    const now = 500_000_000;
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const refreshedAccess = makeJwtAccessToken("acc-active", "fresh");
    const activeCred = makeOAuthCredential("acc-active", { expires: now - 1_000 }); // expired active!
    const inactiveExpiredCred = makeOAuthCredential("acc-inactive", { expires: now - 1_000 }); // expired inactive!
    await store.write({
      version: 1,
      accounts: { active1: activeCred, inactive1: inactiveExpiredCred },
    });

    const refreshedAccountIds: string[] = [];
    const adapter = createMockCodexAdapter({
      refresh: async (cred) => {
        refreshedAccountIds.push(String(cred.accountId));
        return {
          ...cred,
          access: refreshedAccess,
          expires: now + 3_600_000,
        };
      },
    });

    const seenUsageHeaders: Array<Record<string, string>> = [];
    const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["active1", activeCred] });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: adapter,
      now: () => now,
      delay: async () => {},
      fetchFn: async (_url, init) => {
        seenUsageHeaders.push({ ...(init?.headers as Record<string, string>) });
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });

    await harness.emit("session_start");
    // Expire the active credential again after startup.
    await store.update((data) => ({
      ...data,
      accounts: {
        ...data.accounts,
        active1: { ...data.accounts.active1!, expires: now - 500 },
      },
    }));

    const titles = await rpc(harness, "Refresh all");
    assert.match(titles, /1 updated · 0 cached · 1 skipped/);
    assert.ok(refreshedAccountIds.every((id) => id === "acc-active"), "NEVER refresh expired inactive account");
    assert.ok(refreshedAccountIds.length >= 2, "Active account must refresh before quota check");
    assert.equal(seenUsageHeaders.length, 1, "Only active1 hits network; expired inactive1 is NOT queried");
    assert.equal(seenUsageHeaders[0]?.Authorization, `Bearer ${refreshedAccess}`);
  });

  it("records global backoff on reset 429", async () => {
    const now = 600_000_000;
    const { harness, cache, store } = await accountFixture({
      now: () => now,
      resetList: () => makeJsonResponse({}, { status: 429, headers: { "retry-after": "180" } }),
    });
    const { work } = (await store.readAsync()).accounts;
    assert.equal(harness.runtimeApiKeys.get(model.provider), work.access);
    await rpc(harness, "work", "Refresh usage", "work", "Redeem reset credit");
    const { backoff } = await cache.readAsync();
    assert.equal(backoff?.kind, "rate_limit");
    assert.equal(backoff?.until, now + 180_000);
    assert.equal(harness.runtimeApiKeys.get(model.provider), work.access);
    await harness.emit("session_shutdown");
  });

  it("registers only /codex, opens offline, honours the 60s cooldown, and rejects subcommands", async () => {
    let now = 800_000_000;
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    await store.write({
      version: 1,
      accounts: { codex6: makeOAuthCredential("acc-plain", { expires: now + 3_600_000 }) },
    });
    let fetches = 0;
    const harness = createMockPiHarness({ initialModel: model, mode: "rpc" });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter(),
      now: () => now,
      fetchFn: async () => {
        fetches += 1;
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });
    await harness.emit("session_start");
    assert.deepEqual([...harness.commands.keys()], ["codex"]);
    await rpc(harness, "codex6");
    assert.equal(fetches, 0);
    const first = await rpc(harness, "codex6", "Refresh usage", "codex6");
    assert.equal(fetches, 1);
    assert.match(first, /Account: codex6/);
    assert.match(first, /5h limit:.*82% left/);
    assert.match(first, /Usage limit resets:.*1 available/);

    now += 10_000;
    assert.match(await rpc(harness, "codex6", "Refresh usage"), /next refresh in 50s/);
    assert.equal(fetches, 1, "cooldown must not hit the network");

    await harness.commands.get("codex")!.handler("refresh", harness.ctx);
    assert.match(harness.notifications.at(-1)!.message, /without arguments/);
    assert.equal(fetches, 1);
  });

  it("Redeem reset credit retries a failed redemption with the SAME redeem_request_id after confirmation", async () => {
    let now = 900_000_000;
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const codex6 = makeOAuthCredential("acc-redeem", { expires: now + 3_600_000 });
    await store.write({ version: 1, accounts: { codex6 } });
    const bodies: Array<Record<string, unknown>> = [];
    let consumeCalls = 0;
    const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["codex6", codex6] });
    let confirmed = true;
    harness.ctx.ui.confirm = async () => confirmed;
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore: new UsageCacheStore(new InMemoryAccountStorageBackend()),
      provider: createMockCodexAdapter(),
      now: () => now,
      fetchFn: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/consume")) {
          consumeCalls += 1;
          bodies.push(JSON.parse(String(init?.body)));
          if (consumeCalls === 1) return makeJsonResponse({ error: "boom" }, { status: 500, statusText: "Server Error" });
          return makeJsonResponse({ code: "reset", windows_reset: 1 });
        }
        if (u.includes("rate-limit-reset-credits")) {
          return makeJsonResponse({
            available_count: 1,
            credits: [{ id: "credit-1", status: "available", reset_type: "codex_rate_limits" }],
          });
        }
        return makeJsonResponse(makeCodexUsagePayload());
      },
    });
    await harness.emit("session_start");
    await rpc(harness, "codex6", "Refresh usage");
    const redeem = () => rpc(harness, "codex6", "Redeem reset credit");

    confirmed = false;
    await redeem();
    assert.equal(consumeCalls, 0, "declining the confirmation must never consume a credit");

    confirmed = true;
    await redeem(); // 500 -> error, id retained
    assert.match(harness.notifications.at(-1)!.message, /Couldn't reset usage/);
    await redeem(); // still backing off
    assert.equal(consumeCalls, 1);
    now += 5 * 60_000;
    await redeem(); // retry succeeds after backoff
    assert.equal(consumeCalls, 2);
    assert.equal(bodies[0]!.redeem_request_id, bodies[1]!.redeem_request_id);
    assert.equal(bodies[0]!.credit_id, "credit-1");
    assert.ok(harness.notifications.some((n) => /Usage reset\./.test(n.message)));
  });

  it("cancelling panel refresh on Esc during auth sync never triggers fail-closed", async () => {
    const now = 700_000_000;
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    const cacheStore = new UsageCacheStore(new InMemoryAccountStorageBackend());
    const cred = makeOAuthCredential("acc-cancel", { expires: now + 3_600_000 });
    await store.write({ version: 1, accounts: { codex6: cred } });

    let blockToAuth = false;
    let releaseToAuth!: () => void;
    let toAuthBlocked!: () => void;
    const onToAuthBlocked = new Promise<void>((r) => {
      toAuthBlocked = r;
    });

    const adapter = createMockCodexAdapter({
      toAuth: async (c) => {
        if (blockToAuth) {
          toAuthBlocked();
          await new Promise<void>((r) => {
            releaseToAuth = r;
          });
        }
        return { apiKey: c.access };
      },
    });

    const harness = createMockPiHarness({ initialModel: model, mode: "rpc", selection: ["codex6", cred] });
    piCodexExtension(harness.pi as any, {
      store,
      cacheStore,
      provider: adapter,
      now: () => now,
      fetchFn: async () => makeJsonResponse(makeCodexUsagePayload()),
    });

    await harness.emit("session_start");
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), cred.access);

    blockToAuth = true;
    harness.ctx.mode = "tui";
    let input!: (data: string) => void;
    harness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
      const keys = { matches: (data: string, key: string) => data === key };
      const panel = factory({ requestRender() {} }, {}, keys, () => { panel.dispose(); resolve(undefined); });
      input = panel.handleInput;
      input("r");
    });
    const panel = harness.commands.get("codex")!.handler("", harness.ctx);
    await onToAuthBlocked;
    input("tui.select.cancel");
    await new Promise((r) => setImmediate(r));
    input("tui.select.cancel");
    await panel;
    releaseToAuth();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal((await cacheStore.readAsync()).accounts[quotaKey(cred)], undefined);
    assert.equal(harness.runtimeApiKeys.get("openai-codex"), cred.access);
    assert.equal(harness.lastStatus("pi-codex"), "codex6");
  });
});
