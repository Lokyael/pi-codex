import assert from "node:assert/strict";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import piCodexExtension from "../src/index.ts";
import { AccountStore } from "../src/accounts/store.ts";
import { FAIL_CLOSED_API_KEY } from "../src/accounts/auth.ts";
import { normalizeCodexBackendPayload, quotaKey } from "../src/quota/client.ts";
import { FileAccountStorageBackend } from "../src/shared/storage.ts";
import { UsageCacheStore } from "../src/quota/store.ts";
import { usageFacts } from "../src/ui/format.ts";
import {
  createMockCodexAdapter, createMockPiHarness, makeCodexUsagePayload, makeJsonResponse, makeOAuthCredential, makeTempDir,
  codexModel as model, InMemoryAccountStorageBackend,
} from "./test-helpers.ts";

const down = "\x1b[B";
const up = "\x1b[A";
const enter = "\r";
const esc = "\x1b";
const theme = { fg: (color: string, text: string) => `\x1b[${color === "error" ? 31 : color === "warning" ? 33 : 36}m${text}\x1b[0m` };

async function until(condition: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await wait(5);
  }
  assert.fail("Panel did not reach the expected state");
}

async function open(t: TestContext, names: string[], options: {
  pinned?: string;
  cache?: UsageCacheStore;
  fetchFn?: typeof fetch;
} = {}) {
  const prev = process.env.PI_ACCOUNT;
  if (options.pinned) process.env.PI_ACCOUNT = options.pinned;
  else delete process.env.PI_ACCOUNT;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_ACCOUNT;
    else process.env.PI_ACCOUNT = prev;
  });
  const cache = options.cache ?? new UsageCacheStore(new InMemoryAccountStorageBackend());
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const accounts = Object.fromEntries(names.map((name) => [name, makeOAuthCredential(name, name === "expired" ? { expires: 0 } : {})]));
  await store.write({ version: 1, accounts });
  const harness = createMockPiHarness({ initialModel: model, mode: "rpc",
    selection: names.length ? [names[0], accounts[names[0]]] : undefined });
  const requests: string[] = [];
  piCodexExtension(harness.pi as any, {
    store, cacheStore: cache, provider: createMockCodexAdapter(), delay: async () => {},
    fetchFn: async (url, init) => {
      requests.push(new Headers(init?.headers).get("chatgpt-account-id")!);
      if (options.fetchFn) return options.fetchFn(url, init);
      return makeJsonResponse(makeCodexUsagePayload());
    },
  });
  await harness.emit("session_start");
  harness.ctx.mode = "tui";
  let view: (Component & { dispose(): void }) | undefined;
  let repaints = 0;
  harness.ctx.ui.custom = async (factory) => new Promise((resolve) => {
    view = factory({ terminal: { rows: 24 }, requestRender: () => repaints++ }, theme, getKeybindings(), (value: unknown) => {
      view?.dispose();
      view = undefined;
      resolve(value);
    });
  });
  const closed = harness.commands.get("codex")!.handler("", harness.ctx);
  t.after(async () => { await harness.emit("session_shutdown"); await closed; });
  await until(() => !!view);
  const lines = (width = 70) => view!.render(width);
  const text = (width = 70) => stripVTControlCharacters(lines(width).join("\n"));
  const key = (...keys: string[]) => { for (const data of keys) view!.handleInput!(data); };
  return { harness, requests, store, cache, key, text, lines, closed, get visible() { return !!view; }, get repaints() { return repaints; } };
}

it("previews accounts offline in a width-safe list and switches with one Enter", async (t) => {
  const panel = await open(t, ["work", "default2", "zzz"]);
  assert.match(panel.text(), /会话[\s\S]*❯ ● work.* 1\n/);
  assert.doesNotMatch(panel.text(), /\bdefault\b|★|Updated|Status|Available/);
  assert.ok(panel.text().indexOf("default2") < panel.text().indexOf("work"));
  assert.match(panel.text(), /work · 暂无缓存额度/);
  assert.doesNotMatch(panel.text(), /Enter 切换|Esc Back/);
  panel.key(enter, up);
  assert.match(panel.text(), /❯ +default2/);
  assert.match(panel.text(), /Enter 切换 +R 刷新 +D 删除 +Esc 关闭/);
  assert.match(panel.text(24), /会话：0[\s\S]*D 删除 +Esc 关闭/);
  for (const width of [1, 12, 24, 34, 45, 80]) {
    assert.ok(panel.lines(width).every((line) => visibleWidth(line) <= width));
  }
  panel.key(enter);
  await panel.closed;
  assert.equal(panel.harness.runtimeApiKeys.get("openai-codex"), makeOAuthCredential("default2").access);
  assert.deepEqual(panel.requests, []);
});

it("keeps K in the selected details and E in the table, compact layouts and RPC without HTTP", async (t) => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const now = Math.floor(Date.now() / 1000) * 1000;
  const report = normalizeCodexBackendPayload(makeCodexUsagePayload({ rate_limit: {
    primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: now / 1000 + 18000 },
    secondary_window: { used_percent: 95, limit_window_seconds: 604800, reset_at: now / 1000 + 86400 },
  } }), now);
  await cache.updateAsync((data) => {
    data.accounts[quotaKey(makeOAuthCredential("work"))] = { ...report, capacity: {
      updatedAt: now,
      samples: [3, 2, 1].map((i) => ({ primary: 60, weekly: 10, at: now - i * 18_000_000, reset: now - (i - 1) * 18_000_000 })),
    } };
    return data;
  });
  const panel = await open(t, ["work", "other"], { cache });
  assert.match(panel.text(), /5h +7d +E +会话/);
  assert.match(panel.text(), /work +100% +5% \(1d\) +≈30% +1/);
  assert.match(panel.text(), /套餐：plus · K≈6\.0× · 重置：1/);
  assert.match(panel.text(53), /5h +7d +E[\s\S]*会话：1/);
  assert.match(panel.text(48), /E≈30%/);
  assert.match(panel.text(24), /7d 5% \(1d\)\n +E +≈30%[\s\S]*K≈6\.0×/);
  for (const width of [24, 42, 43, 50, 51, 60, 61, 80]) {
    assert.ok(panel.lines(width).every((line) => visibleWidth(line) <= width));
  }
  panel.key(up);
  assert.doesNotMatch(panel.text(), /K≈/);
  panel.key(esc);
  await panel.closed;
  panel.harness.ctx.mode = "rpc";
  let labels: string[] = [];
  panel.harness.ctx.ui.select = async (_, options) => { labels = options; return undefined; };
  await panel.harness.commands.get("codex")!.handler("", panel.harness.ctx);
  assert.match(labels[1], /work · 5h 100% · 7d 5% \(1d\) · E≈30% · 会话：1/);
  assert.deepEqual(panel.requests, []);
});

it("shows both reset times per account and repaints an unfocused weekly countdown offline", async (t) => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const now = Math.floor(Date.now() / 1000) * 1000;
  const seed = (name: string, primary: number, weekly: number) => cache.recordSuccess({
    accountKey: quotaKey(makeOAuthCredential(name)), fetchedAt: now,
    report: normalizeCodexBackendPayload({ rate_limit: {
      primary_window: { used_percent: 100, reset_at: now / 1000 + primary },
      secondary_window: { used_percent: 36, reset_at: now / 1000 + weekly },
    } }, now),
  });
  await seed("work", 3600, 5 * 86400);
  await seed("other", 600, 2 * 86400 + 59 * 60 + 5);
  const panel = await open(t, ["work", "other"], { cache });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  for (const width of [43, 53, 64, 80]) {
    assert.match(panel.text(width), /❯ ● work +0% \(1h\) +64% \(5d\)/);
    assert.match(panel.text(width), /other +0% \(10m\) +64% \(2d1h\)/);
  }
  assert.match(panel.text(24), /other\n +5h 0% \(10m\)\n +7d 64% \(2d1h\)/);
  const before = panel.repaints;
  t.mock.timers.tick(4_999);
  assert.equal(panel.repaints, before);
  t.mock.timers.tick(1);
  assert.equal(panel.repaints, before + 1);
  assert.match(panel.text(), /other +0% \(10m\) +64% \(2d59m\)/);
  panel.key(esc);
  await panel.closed;
  panel.harness.ctx.mode = "rpc";
  let labels: string[] = [];
  panel.harness.ctx.ui.select = async (_, options) => { labels = options; return undefined; };
  await panel.harness.commands.get("codex")!.handler("", panel.harness.ctx);
  assert.match(labels[0], /other · 5h 0% \(10m\) · 7d 64% \(2d59m\)/);
  assert.deepEqual(panel.requests, []);
});

it("does not repaint unused base or model windows at their reported reset times", async (t) => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const now = Math.floor(Date.now() / 1000) * 1000;
  const unused = { used_percent: 0, reset_at: now / 1000 + 5 };
  const report = normalizeCodexBackendPayload({
    rate_limit: { primary_window: unused, secondary_window: unused },
    additional_rate_limits: [{ limit_name: "Spark", rate_limit: { primary_window: unused } }],
  }, now);
  await cache.recordSuccess({ accountKey: quotaKey(makeOAuthCredential("work")), fetchedAt: now, report });
  const panel = await open(t, ["work"], { cache });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const text = panel.text();
  assert.match(text, /work +100% +100%[\s\S]*Spark 5h 100%/);
  assert.doesNotMatch(text, /100% \(/);
  const before = panel.repaints;
  t.mock.timers.tick(5_000);
  assert.equal(panel.repaints, before);
  assert.equal(panel.text(), text);
  assert.deepEqual(panel.requests, []);
});

it("shows only extra windows below the table and updates the focused model countdown offline", async (t) => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const now = Math.floor(Date.now() / 1000) * 1000;
  const report = normalizeCodexBackendPayload(makeCodexUsagePayload({
    credits: { has_credits: true, balance: 42 },
    additional_rate_limits: [{ limit_name: "Spark", rate_limit: {
      primary_window: { used_percent: 90, reset_at: now / 1000 + 5 },
    } }],
  }), now);
  await cache.recordSuccess({ accountKey: quotaKey(makeOAuthCredential("other")), fetchedAt: now, report });
  const panel = await open(t, ["work", "other"], { cache });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  assert.doesNotMatch(panel.text(), /Spark|套餐：|点数：|重置：/);
  panel.key(up);
  assert.match(panel.text(), /other · 套餐：plus · 点数：42 · 重置：1\nSpark 5h 10% \(1m\)/);
  assert.equal(panel.text().match(/82%/g)?.length, 1);
  assert.match(panel.text(24), /点数：42[\s\S]*Spark 5h 10% \(1m\)/);
  const before = panel.repaints;
  t.mock.timers.tick(5_000);
  assert.equal(panel.repaints, before + 1);
  assert.match(panel.text(), /Spark 5h ≈100%/);
  panel.key(down);
  assert.doesNotMatch(panel.text(), /Spark|套餐：|点数：|重置：/);
  assert.deepEqual(panel.requests, []);
});

it("keeps the selected account and shortcuts visible while paging through extra limits", async (t) => {
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const now = Date.now();
  const report = normalizeCodexBackendPayload(makeCodexUsagePayload({
    additional_rate_limits: Array.from({ length: 18 }, (_, i) => ({
      limit_name: `Model-${i}`, rate_limit: { primary_window: { used_percent: 10, reset_at: Math.floor(now / 1000) + 600 } },
    })),
  }), now);
  await cache.recordSuccess({ accountKey: quotaKey(makeOAuthCredential("work")), fetchedAt: now, report });
  const panel = await open(t, ["work", "other"], { cache });
  assert.match(panel.text(), /Model-0 5h[\s\S]*PgUp\/PgDn 1\/2/);
  assert.ok(panel.lines().length <= 20);
  panel.key("\x1b[6~");
  assert.match(panel.text(), /❯ ● work[\s\S]*Model-17 5h[\s\S]*U 重置/);
  panel.key(up, down);
  assert.match(panel.text(), /Model-0 5h/);
  assert.deepEqual(panel.requests, []);
});

it("estimates only windows that rolled over after capture without changing cached quota", async (t) => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const cache = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const key = quotaKey(makeOAuthCredential("work"));
  const capturedAt = now - 90_000;
  const report = normalizeCodexBackendPayload({ rate_limit: {
    primary_window: { used_percent: 100, reset_at: now / 1000 },
    secondary_window: { used_percent: 36, reset_at: now / 1000 + 3600 },
  } }, capturedAt);
  const before = await cache.recordSuccess({ accountKey: key, report, fetchedAt: capturedAt });
  const panel = await open(t, ["work"], { cache });
  assert.match(panel.text(), /work +≈100% +64% \(1h\)/);
  assert.doesNotMatch(panel.text(100), /5h limit:|7d limit:/);
  assert.deepEqual(panel.requests, []);
  assert.deepEqual(await cache.readAsync(), before);
  panel.key("r");
  await until(() => panel.text().includes("82%"));
  assert.doesNotMatch(panel.text(), /≈/);
  assert.deepEqual(panel.requests, ["work"]);
});

it("refreshes the selected inactive account in place without activation, duplicate requests or notifications", async (t) => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const panel = await open(t, ["work", "other"], { fetchFn: async () => {
    await ready;
    return makeJsonResponse(makeCodexUsagePayload());
  } });
  panel.key(up, "R", "r", enter, "d", "u");
  assert.match(panel.text(), /同步中 other/);
  panel.key(down);
  await until(() => panel.requests.length > 0);
  release();
  await until(() => panel.text().includes("82%"));
  assert.match(panel.text(), /❯ ● work/);
  panel.key(up, "r");
  await until(() => panel.text().includes("后可刷新"));
  assert.match(panel.text(), /套餐：plus · 重置：1/);
  assert.doesNotMatch(panel.text(), /U 重置/);
  panel.key("u", esc);
  await panel.closed;
  assert.deepEqual(panel.requests, ["other"]);
  assert.equal(panel.harness.runtimeApiKeys.get("openai-codex"), makeOAuthCredential("work").access);
  assert.equal(panel.harness.notifications.length, 0);
});

it("refreshes all serially in the open panel and updates the footer without chat notifications", async (t) => {
  const panel = await open(t, ["work", "expired", "other"]);
  panel.key(down, down);
  assert.match(panel.text(), /❯ 全部刷新/);
  panel.key(enter);
  await until(() => panel.text().includes("已更新 2"));
  assert.deepEqual(panel.requests, ["work", "other"]);
  panel.key(up, up);
  assert.match(panel.text(), /❯ ● work +82% \(2h14m\) +64% \(5d\)/);
  assert.match(panel.text(), /other +82% \(2h14m\) +64% \(5d\)/);
  assert.match(panel.harness.lastStatus()!, /work · 5h 82%/);
  assert.equal(panel.harness.notifications.length, 0);
  assert.match(panel.text(), /重置：1[\s\S]*U 重置/);
});

it("requires confirmation for removal and reset shortcuts, retaining focus on cancellation", async (t) => {
  const paths: string[] = [];
  const panel = await open(t, ["work", "other"], { fetchFn: async (url) => {
    const path = String(url).split("/").at(-1)!;
    paths.push(path);
    return makeJsonResponse(path === "usage" ? makeCodexUsagePayload() : { available_count: 1 });
  } });
  let confirmations = 0;
  panel.harness.ctx.ui.confirm = async () => { confirmations++; return false; };
  panel.key(up, "d");
  await until(() => confirmations === 1 && panel.visible);
  assert.match(panel.text(), /❯ +other/);
  assert.ok((await panel.store.readAsync()).accounts.other);
  panel.key(down, "u", "r");
  await until(() => panel.text().includes("U 重置"));
  panel.key("u");
  await until(() => confirmations === 2 && panel.visible);
  assert.match(panel.text(), /❯ ● work[\s\S]*U 重置/);
  assert.deepEqual(paths, ["usage", "rate-limit-reset-credits"]);
});

it("keeps the failed selection visible and blocks requests until a working login is selected", async (t) => {
  const panel = await open(t, ["work", "other"]);
  await panel.store.update((state) => ({ ...state, accounts: { ...state.accounts,
    other: { ...state.accounts.other, availableModelIds: [false] },
  } }));
  panel.key(up, enter);
  await until(() => panel.visible && panel.text().includes("已阻止请求"));
  assert.match(panel.text(), /❯ ● other/);
  assert.equal(panel.harness.runtimeApiKeys.get(model.provider), FAIL_CLOSED_API_KEY);
  await panel.harness.emit("before_agent_start");
  await panel.harness.emit("turn_start");
  assert.equal(panel.harness.abortCount, 1);
  panel.key(down, enter);
  await panel.closed;
  assert.equal(panel.harness.runtimeApiKeys.get(model.provider), makeOAuthCredential("work").access);
  assert.deepEqual(panel.requests, []);
});

it("marks failed rows after 全部刷新 and previews their reason locally", async (t) => {
  const panel = await open(t, ["work", "other"], { fetchFn: async (_, init) =>
    new Headers(init?.headers).get("chatgpt-account-id") === "other"
      ? makeJsonResponse({}, { status: 401, statusText: "Unauthorized" })
      : makeJsonResponse(makeCodexUsagePayload()) });
  panel.key(down, down, enter);
  await until(() => panel.text().includes("已更新 1"));
  assert.match(panel.text(), /!other/);
  panel.key(down);
  assert.match(panel.text(), /401 Unauthorized/);
  assert.deepEqual(panel.requests, ["work", "other"]);
  assert.equal(panel.harness.notifications.length, 0);
});

it("hides empty/zero credits and reset counts only in inline usage facts", () => {
  const entry = {
    windows: [{
      id: "codex:primary", groupId: "codex", groupLabel: "Codex", label: "5h",
      remaining: 80, usedPercent: 20, measuredAt: 1, resetsAt: 2,
    }],
    metrics: [
      { id: "reset-credits", value: 0 },
      { id: "credits", value: "none" },
    ],
    notes: ["Plan: plus"],
  };
  assert.deepEqual(usageFacts(entry, "inline"), ["套餐：plus"]);
  assert.deepEqual(usageFacts(entry, "full"), ["套餐：plus", "可用重置：0 次", "点数：none"]);
  const strZero = { ...entry, metrics: [{ id: "reset-credits", value: "0" }, { id: "credits", value: 0 }] };
  assert.deepEqual(usageFacts(strZero, "inline"), ["套餐：plus"]);
  const nonZero = { ...entry, metrics: [{ id: "reset-credits", value: 1 }, { id: "credits", value: "unlimited" }] };
  assert.deepEqual(usageFacts(nonZero, "inline"), ["套餐：plus", "重置：1", "点数：unlimited"]);
});

it("keeps PI_ACCOUNT pinned and never queries an expired inactive credential", async (t) => {
  const panel = await open(t, ["work", "expired"], { pinned: "work" });
  assert.doesNotMatch(panel.text(), /D 删除|Enter 切换/);
  panel.key("d", up, "r", enter);
  assert.match(panel.text(), /❯ +expired[\s\S]*令牌已过期/);
  assert.doesNotMatch(panel.text(), /切换|R 刷新/);
  assert.match(panel.text(), /D 删除/);
  assert.deepEqual(panel.requests, []);
  assert.equal(panel.harness.runtimeApiKeys.get("openai-codex"), makeOAuthCredential("work").access);
});

it("has no startup default and keeps the panel open after a stale selection", async (t) => {
  const panel = await open(t, ["work", "extra"]);
  panel.key(up);
  assert.doesNotMatch(panel.text(), /default/i);
  assert.equal(panel.harness.runtimeApiKeys.get("openai-codex"), makeOAuthCredential("work").access);
  await panel.store.update((state) => ({ ...state, accounts: { work: state.accounts.work } }));
  panel.key(enter);
  await until(() => panel.visible && panel.text().includes("no longer available"));
  assert.equal(panel.harness.runtimeApiKeys.get("openai-codex"), makeOAuthCredential("work").access);
  assert.deepEqual(panel.requests, []);
});

it("degrades to offline account management without resetting corrupt cache guards", async (t) => {
  const backend = new InMemoryAccountStorageBackend();
  const broken = '{"version":1,"backoff":';
  backend.value = broken;
  const cache = new UsageCacheStore(backend);
  const panel = await open(t, ["work", "other"], { cache });
  assert.match(panel.text(), /额度缓存不可用/);
  assert.doesNotMatch(panel.text(), /R 刷新/);
  panel.key("r", enter);
  assert.doesNotMatch(panel.text(), /全部刷新|U 重置/);
  panel.key("u", up, enter);
  await panel.closed;
  assert.equal(panel.harness.runtimeApiKeys.get(model.provider), makeOAuthCredential("other").access);
  await assert.rejects(cache.recordConsumption("work"), /Cannot verify/);
  assert.equal(backend.value, broken);
  assert.deepEqual(panel.requests, []);
});

it("renders empty and single-account views without a phantom default", async (t) => {
  const panel = await open(t, []);
  assert.match(panel.text(), /未配置账户。*\n❯ 添加账户/);
  assert.doesNotMatch(panel.text(), /default|刷新/);
  await panel.store.write({ version: 1, accounts: { solo: makeOAuthCredential("solo") } });
  panel.key(enter); // cancel the name prompt and reload local accounts
  await until(() => panel.visible && panel.text().includes("solo"));
  assert.match(panel.text(), /solo +— +—/);
  assert.doesNotMatch(panel.text(), /default/);
  assert.deepEqual(panel.requests, []);
});

it("updates a scrolled selection from another writer and disposes the cache watcher on close", async (t) => {
  const tmp = makeTempDir();
  t.after(tmp.cleanup);
  const path = join(tmp.dir, "cache.json");
  const cache = new UsageCacheStore(new FileAccountStorageBackend(path));
  const writer = new UsageCacheStore(new FileAccountStorageBackend(path));
  const panel = await open(t, Array.from({ length: 18 }, (_, i) => `user-${String(i).padStart(2, "0")}`), { cache });
  panel.key(up, up, up);
  assert.match(panel.text(), /18\/18/);
  const changes = panel.repaints;
  const now = Date.now();
  await writer.recordSuccess({ accountKey: quotaKey(makeOAuthCredential("user-17")), fetchedAt: now,
    report: normalizeCodexBackendPayload(makeCodexUsagePayload(), now) });
  await until(() => panel.repaints > changes);
  assert.match(panel.text(), /❯ +user-17 +82% \(2h14m\) +64% \(5d\)/);
  panel.key(esc);
  await panel.closed;
  const final = panel.repaints;
  await writer.updateAsync((data) => ({ ...data, accounts: {} }));
  await wait(120);
  assert.equal(panel.repaints, final);
  assert.deepEqual(panel.requests, []);
});
