import assert from "node:assert/strict";
import { it } from "node:test";
import { normalizeCodexBackendPayload, quotaKey } from "../src/quota/client.ts";
import { emptyCacheData, UsageCacheStore } from "../src/quota/store.ts";
import { projectQuota } from "../src/quota/windows.ts";
import { rankAccounts } from "../src/sessions/allocation.ts";
import { statusline } from "../src/ui/statusline.ts";
import { codexModel as model, InMemoryAccountStorageBackend, makeOAuthCredential } from "./test-helpers.ts";

const now = 1_800_000_000_000;
const second = now / 1000;
function measured(primary: number, weekly: number, age: number, reset = second + 3600) {
  return normalizeCodexBackendPayload({ rate_limit: {
    primary_window: { used_percent: 100 - primary, reset_at: reset, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 100 - weekly, reset_at: second + 86400, limit_window_seconds: 604800 },
  } }, now - age * 60_000);
}

it("orders by 5h, 7d, measured before inferred, capture time and name, independently of refresh TTLs", () => {
  const reports = {
    low: measured(1, 100, 1),
    recent: measured(83, 19, 1),
    moreWeekly: measured(83, 20, 120),
    reset: measured(0, 19, 5, second),
    resetMoreWeekly: measured(0, 20, 5, second),
    confirmed: measured(100, 19, 60),
    z: measured(83, 19, 15),
    a: measured(83, 19, 15),
    empty: measured(100, 0, 1),
  };
  const accounts = Object.fromEntries(Object.keys(reports).map((name) => [name, makeOAuthCredential(name)]));
  const cache = emptyCacheData();
  for (const [name, report] of Object.entries(reports)) {
    cache.accounts[quotaKey(accounts[name])] = report;
  }
  const ranked = rankAccounts({ ...accounts, zAlias: accounts.confirmed }, cache, model, now);
  assert.deepEqual(ranked.map((candidate) => candidate.account),
    ["resetMoreWeekly", "confirmed", "reset", "moreWeekly", "recent", "a", "z", "low"]);
});

it("does not make a positive measurement eligible without a valid reset and both base windows", () => {
  const accounts = { work: makeOAuthCredential("work") };
  const key = quotaKey(accounts.work);
  const cache = emptyCacheData();
  const [primary, weekly] = measured(90, 70, 30).windows;
  for (const windows of [
    [primary], [weekly], [{ ...primary, resetsAt: undefined }, weekly],
    [{ ...primary, resetsAt: primary.measuredAt }, weekly],
    [primary, { ...weekly, measuredAt: now + 1 }],
    [{ ...primary, remaining: 101 }, weekly],
  ]) {
    cache.accounts[key] = { metrics: [], windows };
    assert.deepEqual(rankAccounts(accounts, cache, model, now), []);
  }
});

it("starts each countdown only after measured usage, even when the percentage rounds to 100%", () => {
  const quota = measured(100, 100, 1);
  const input = { model, accountLabel: "work", quota };
  for (const at of [now, now + 86400_000]) {
    assert.deepEqual(statusline(input, at), { text: "work · 5h 100% · 7d 100%", next: undefined });
  }
  const active = measured(99.9, 100, 0);
  assert.deepEqual(statusline({ ...input, quota: active }, now), {
    text: "work · 5h >99% (1h) · 7d 100%", next: now + 60_000,
  });
  assert.equal(statusline({ ...input, quota: active }, now + 3600_000).text, "work · 5h ≈100% · 7d 100%");
});

it("does not use an idle window's reset time to clear unmeasured consumption", () => {
  const dirty = { ...measured(100, 70, 1), unmeasuredAt: now };
  assert.deepEqual(projectQuota(dirty, now + 86400_000).map((w) => w.remaining), [null, 100]);
});

it("merges out-of-order GET and model snapshots per window, preserving exhausted weekly evidence", async () => {
  const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const accounts = { work: makeOAuthCredential("work") };
  const key = quotaKey(accounts.work);
  const save = (report: ReturnType<typeof measured>) => store.recordSuccess({
    accountKey: key, report, fetchedAt: now,
  });
  const partial = (remaining: number, age: number) => measured(remaining, 10, age).windows.slice(0, 1);
  await store.recordConsumption(key, partial(83, 2));
  await save(measured(100, 0, 3));
  await store.recordConsumption(key, partial(80, 1));
  const cache = await store.readAsync();
  assert.deepEqual(projectQuota(cache.accounts[key], now).map((w) => w.remaining), [80, 0]);
  assert.deepEqual(rankAccounts(accounts, cache, model, now), []);
  const input = { model, accountLabel: "work", quota: cache.accounts[key] };
  assert.equal(statusline(input, now).text, "work · 5h 80% (1h) · 7d 0% (1d) · E0%");
  const later = now + 86400_000;
  assert.equal(statusline(input, later).text, "work · 5h ≈100% · 7d ≈100%");
  assert.equal(rankAccounts(accounts, cache, model, later)[0]?.account, "work");
  assert.deepEqual(await store.readAsync(), cache);
});

it("will not reuse old estimates for a turn consumed after the reset, even if an earlier GET finishes late", async () => {
  const store = new UsageCacheStore(new InMemoryAccountStorageBackend());
  const accounts = { work: makeOAuthCredential("work") };
  const accountKey = quotaKey(accounts.work);
  const report = measured(80, 40, 2, second - 30);
  await store.recordConsumption(accountKey, undefined, now - 1000);
  const saved = await store.recordSuccess({ accountKey, report, fetchedAt: now });
  assert.deepEqual(rankAccounts(accounts, saved, model, now), []);
  assert.equal(statusline({ model, accountLabel: "work", quota: saved.accounts[accountKey] }, now).text, "work");
  const observed = await store.recordConsumption(accountKey, measured(77, 30, 0).windows);
  assert.equal(rankAccounts(accounts, observed, model, now)[0]?.primary, 77);
});
