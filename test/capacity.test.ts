import assert from "node:assert/strict";
import { it } from "node:test";
import { join } from "node:path";
import { FileAccountStorageBackend } from "../src/shared/storage.ts";
import { capacityView } from "../src/quota/capacity.ts";
import { normalizeCodexBackendPayload, quotaKey } from "../src/quota/client.ts";
import { UsageCacheStore } from "../src/quota/store.ts";
import { projectQuota, type AccountQuota } from "../src/quota/windows.ts";
import { rankAccounts } from "../src/sessions/allocation.ts";
import { formatCodexUsageDetail } from "../src/ui/format.ts";
import { statusline } from "../src/ui/statusline.ts";
import { codexModel as model, InMemoryAccountStorageBackend, makeOAuthCredential, makeTempDir } from "./test-helpers.ts";

const start = 1_800_000_000_000;
const cycle = 5 * 3600_000;
const week = 7 * 86400_000;
const account = makeOAuthCredential("work");
const key = quotaKey(account);
function report(at: number, primary: number, weekly: number, plan = "plus") {
  const boundary = (ms: number) => (start + (Math.floor((at - start) / ms) + 1) * ms) / 1000;
  return normalizeCodexBackendPayload({ plan_type: plan, rate_limit: {
    primary_window: { used_percent: 100 - primary, limit_window_seconds: 18000, reset_at: boundary(cycle) },
    secondary_window: { used_percent: 100 - weekly, limit_window_seconds: 604800, reset_at: boundary(week) },
  } }, at);
}
const view = (entry: AccountQuota, now: number) => capacityView(entry, projectQuota(entry, now), now);
const status = (quota: AccountQuota, now: number) => statusline({ model, accountLabel: "work", quota }, now).text;

async function learn(store: UsageCacheStore, count = 3) {
  for (let i = 0; i < count; i++) {
    const at = start + cycle * i;
    const weekly = 99 - 10 * i;
    await store.recordSuccess({ accountKey: key, report: report(at, 95, weekly), fetchedAt: at });
    const consume = (ms: number, primary: number, left: number) =>
      store.recordConsumption(key, report(at + ms, primary, left).windows, at + ms);
    await consume(1000, 94, weekly);
    await consume(2000, 65, weekly - 5);
    await consume(3000, 35, weekly - 10);
    if (i < 2) assert.equal(view((await store.readAsync()).accounts[key], at + 3000).ratio, undefined);
  }
  return (await store.readAsync()).accounts[key];
}

it("learns one cumulative sample per 5h cycle across paired GETs and confirmed model observations", async () => {
  const backend = new InMemoryAccountStorageBackend();
  const store = new UsageCacheStore(backend);
  const entry = await learn(store);
  const now = start + 3 * cycle;
  assert.deepEqual(entry.capacity?.samples.map((s) => [s.primary, s.weekly]), [[60, 10], [60, 10], [60, 10]]);
  assert.equal(view(entry, now).ratio, 6);
  const second = new UsageCacheStore(backend);
  const idle = report(now, 100, 5);
  const snapshot = await second.recordSuccess({ accountKey: key, report: idle, fetchedAt: now });
  const quota = snapshot.accounts[key];
  assert.equal(quota.capacity?.anchor, undefined);
  assert.equal(view(quota, now).effective?.remaining, 30);
  assert.match(status(quota, now)!, /5h 100% · 7d 5% .* · E≈30%$/);
  assert.match(formatCodexUsageDetail("work", quota, now).join("\n"), /E： +≈30%\nK： +≈6.0×/);
  assert.equal(rankAccounts({ work: account, alias: account }, snapshot, model, now)[0].primary, 100);
  assert.deepEqual(await store.readAsync(), snapshot, "reading E must not write projections or samples");
  const other = await store.recordConsumption("other", idle.windows, now);
  assert.equal(other.accounts.other.capacity, undefined);
  assert.equal(view(quota, now + 30 * 86400_000).ratio, undefined);
});

it("suppresses ambiguous, imprecise or mixed-time E and never applies base K to a model-specific status", async () => {
  const entry = await learn(new UsageCacheStore(new InMemoryAccountStorageBackend()));
  const now = start + 3 * cycle;
  const current = (primary: number, weekly: number) => ({ ...entry, ...report(now, primary, weekly) });
  assert.deepEqual(view(current(80, 70), now).effective, { remaining: 80, estimated: false, weeklyLimited: false });
  assert.doesNotMatch(status(current(80, 70), now)!, / · E/);
  assert.equal(view(current(30, 5), now).effective, undefined);
  assert.equal(view(current(80, 1), now).effective, undefined);
  assert.equal(view(current(80, 2), now).effective?.remaining, 12);
  assert.equal(view(current(80, 5), now + cycle).effective?.remaining, 30);
  assert.match(status(current(80, 5), now + cycle)!, /5h ≈100% .*E≈30%/);
  assert.doesNotMatch(status(current(80, 5), start + week)!, / · E/);
  const mixed = current(80, 5);
  mixed.windows[0].measuredAt--;
  assert.equal(view(mixed, now).effective, undefined);
  const extra = current(80, 5);
  extra.windows.push({ ...extra.windows[0], id: `${model.id}:primary`, groupId: model.id, groupLabel: "Spark" });
  assert.match(status(extra, now)!, /Spark 5h 80% \(5h\)$/);
  assert.match(status(report(now, 99.8, 0.3), now)!, /5h >99% .*7d <1%/);
  assert.match(status(report(now, 99.8, 0), now)!, / · E0%$/);
  assert.doesNotMatch(status(report(now, 0, 20), now)!, / · E/);
});

it("does not train on partial, duplicate, older or speculative observations and stops on a reset or increase", async () => {
  const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const save = async (at: number, primary: number, weekly: number) =>
    (await store.recordConsumption(key, report(start + at, primary, weekly).windows, start + at)).accounts[key];
  await save(0, 100, 90);
  const initial = await save(1000, 90, 89);
  assert.equal(initial.capacity?.samples.length, 0);
  const paired = await save(2000, 60, 84);
  await store.recordConsumption(key, report(start + 3000, 55, 83).windows.slice(0, 1), start + 3000);
  const partial = await store.recordConsumption(key, report(start + 3000, 55, 83).windows.slice(1), start + 3000);
  assert.deepEqual(partial.accounts[key].capacity, paired.capacity);
  const late = await store.recordSuccess({ accountKey: key, report: report(start + 2500, 20, 5), fetchedAt: start + 4000 });
  assert.deepEqual(late.accounts[key].capacity, paired.capacity);
  const newer = await save(5000, 30, 79);
  assert.equal(newer.capacity?.samples[0].primary, 60);
  assert.deepEqual((await save(5000, 30, 79)).capacity, newer.capacity);
  const increase = await save(6000, 50, 78);
  assert.deepEqual(increase.capacity?.samples, []);
  await store.interruptCapacity(key, start + 7000);
  const restarted = await save(8000, 20, 73);
  assert.deepEqual(restarted.capacity?.samples, []);
  assert.equal(restarted.capacity?.anchor?.primary, 20);
  await assert.rejects(store.recordConsumption(key, report(start + 9000, 10, 71).windows, start + 9000,
    undefined, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual((await store.readAsync()).accounts[key].capacity, restarted.capacity);
});

it("invalidates K when a plan change arrives behind a newer model observation, without replaying old windows", async () => {
  const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
  await learn(store);
  const at = start + 3 * cycle;
  const pending = report(at, 80, 6, "pro");
  const modelWindows = report(at + 1000, 75, 5).windows;
  const before = await store.recordConsumption(key, modelWindows, at + 1000);
  assert.equal(view(before.accounts[key], at + 1000).ratio, 6);
  const saved = await store.recordSuccess({ accountKey: key, report: pending, fetchedAt: at + 2000 });
  const entry = saved.accounts[key];
  assert.deepEqual(entry.notes, ["Plan: pro"]);
  assert.deepEqual(entry.windows, modelWindows);
  assert.equal(entry.capacity, undefined);
  assert.equal(view(entry, at + 2000).effective, undefined);

  const restarted = await store.recordConsumption(key, report(at + 3000, 70, 4).windows, at + 3000);
  assert.equal(restarted.accounts[key].capacity?.plan, "Plan: pro");
  const stale = await store.recordSuccess({ accountKey: key, report: report(at, 90, 10), fetchedAt: at + 500 });
  assert.deepEqual(stale.accounts[key].capacity, restarted.accounts[key].capacity);
});

it("breaks an active interval on a partial increase or deadline change without losing completed cycles", async () => {
  for (const change of ["primary", "weekly", "deadline"]) {
    const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
    const previous = await learn(store, 1);
    const at = start + cycle;
    await store.recordConsumption(key, report(at, 90, 89).windows, at);
    await store.recordConsumption(key, report(at + 1000, 60, 84).windows, at + 1000);
    const partial = report(at + 2000, change === "primary" ? 80 : 50, 87);
    partial.windows = [partial.windows[change === "weekly" ? 1 : 0]];
    if (change === "deadline") partial.windows[0].resetsAt! += 1000;
    const interrupted = change === "primary"
      ? await store.recordConsumption(key, partial.windows, at + 2000)
      : await store.recordSuccess({ accountKey: key, report: partial, fetchedAt: at + 2000 });
    assert.equal(interrupted.accounts[key].capacity?.anchor, undefined, change);
    assert.deepEqual(interrupted.accounts[key].capacity?.samples, previous.capacity?.samples, change);
    const resumed = await store.recordConsumption(key, report(at + 3000, 30, 79).windows, at + 3000);
    assert.equal(resumed.accounts[key].capacity?.anchor?.primary, 30);
    assert.deepEqual(resumed.accounts[key].capacity?.samples, previous.capacity?.samples);
  }
});

it("detects a rebound below the last paired reading after a partial decrease", async () => {
  const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
  await store.recordConsumption(key, report(start, 90, 90).windows, start);
  await store.recordConsumption(key, report(start + 1000, 60, 85).windows, start + 1000);
  await store.recordConsumption(key, report(start + 2000, 30, 80).windows.slice(0, 1), start + 2000);
  const resumed = await store.recordConsumption(key, report(start + 3000, 50, 79).windows, start + 3000);
  assert.equal(resumed.accounts[key].capacity?.anchor?.primary, 50);
  assert.deepEqual(resumed.accounts[key].capacity?.samples, []);
});

it("retains bounded history, rejects unstable K and invalidates incompatible plans and periods", async () => {
  const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const entry = await learn(store, 9);
  assert.equal(entry.capacity?.samples.length, 8);
  const at = start + 9 * cycle;
  await store.recordConsumption(key, report(at, 95, 9).windows, at);
  const unstable = await store.recordConsumption(key, report(at + 1000, 15, 7).windows, at + 1000);
  assert.equal(view(unstable.accounts[key], at + 1000).ratio, undefined);
  const changed = await store.recordSuccess({ accountKey: key, report: report(at + 2000, 15, 7, "pro"), fetchedAt: at + 2000 });
  assert.deepEqual(changed.accounts[key].capacity?.samples, []);
  const different = report(at + 3000, 10, 6);
  different.windows[0].windowMinutes = 120;
  const next = await store.recordConsumption(key, different.windows, at + 3000);
  assert.equal(next.accounts[key].capacity, undefined);
});

it("serializes two writers without counting the same interval twice", async (t) => {
  const dir = makeTempDir();
  t.after(dir.cleanup);
  const open = () => new UsageCacheStore(new FileAccountStorageBackend(join(dir.dir, "quota.json")));
  const first = open();
  const second = open();
  await first.recordConsumption(key, report(start, 99, 90).windows, start);
  await Promise.all([
    first.recordConsumption(key, report(start + 1000, 69, 85).windows, start + 1000),
    second.recordSuccess({ accountKey: key, report: report(start + 2000, 39, 80), fetchedAt: start + 3000 }),
  ]);
  const entry = (await open().readAsync()).accounts[key];
  assert.deepEqual(entry.capacity?.samples, [{ primary: 60, weekly: 10, reset: start + cycle, at: start + 2000 }]);
});

it("discards corrupt optional statistics without losing quota, shared budget, lease or backoff", async () => {
  const backend = new InMemoryAccountStorageBackend();
  const store = new UsageCacheStore(backend);
  await learn(store);
  const data = JSON.parse(backend.value!);
  data.accounts[key].capacity.samples[0].weekly = -1;
  data.backoff = { kind: "rate_limit", updatedAt: start, until: start + cycle, level: 1 };
  data.passiveTimestamps = [start];
  data.request = { id: "in-progress", until: start + 1000 };
  backend.value = JSON.stringify(data);
  const saved = await store.updateAsync((cache) => cache);
  assert.equal(saved.accounts[key].capacity, undefined);
  assert.deepEqual(saved.accounts[key].windows, data.accounts[key].windows);
  assert.deepEqual(saved.backoff, data.backoff);
  assert.deepEqual(saved.passiveTimestamps, [start]);
  assert.deepEqual(saved.request, data.request);
});
