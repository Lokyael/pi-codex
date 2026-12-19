import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { AccountStore, ACCOUNTS_FILE, parseAccountsData } from "../src/accounts/store.ts";
import { FileAccountStorageBackend } from "../src/shared/storage.ts";
import { InMemoryAccountStorageBackend, makeOAuthCredential, makeTempDir } from "./test-helpers.ts";
import { resetPiStubs, setTestAgentDir } from "./pi-stubs.ts";
import { UsageCacheStore, USAGE_CACHE_FILE } from "../src/quota/store.ts";
import { SessionOccupancy, STATE_FILE } from "../src/sessions/occupancy.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  resetPiStubs();
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("FileAccountStorageBackend & AccountStore", () => {
  it("does not start parallel budget and occupancy files over an existing installation", async () => {
    const tmp = makeTempDir();
    cleanups.push(tmp.cleanup);
    setTestAgentDir(tmp.dir);
    const priorBudget = join(tmp.dir, "pi-codex-cache.json");
    const priorSeats = join(tmp.dir, "pi-codex-state.json");
    writeFileSync(priorBudget, "unreadable budget");
    writeFileSync(priorSeats, "unknown seats");
    const cache = new UsageCacheStore();
    await assert.rejects(cache.readAsync(), /Conflicting/);
    await assert.rejects(cache.recordConsumption("test"), /Conflicting/);
    const seats = new SessionOccupancy();
    assert.equal(seats.counts(), undefined);
    assert.equal(seats.set(`id:${"a".repeat(64)}`, true), false);
    assert.equal(existsSync(join(tmp.dir, USAGE_CACHE_FILE)), false);
    assert.equal(existsSync(join(tmp.dir, STATE_FILE)), false);
    assert.equal(readFileSync(priorBudget, "utf8"), "unreadable budget");
    assert.equal(readFileSync(priorSeats, "utf8"), "unknown seats");
  });

  it("serializes concurrent cross-handle writes with proper-lockfile and writes atomic 0600 files", async () => {
    const tmp = makeTempDir();
    cleanups.push(tmp.cleanup);
    const filePath = join(tmp.dir, ACCOUNTS_FILE);

    const storeA = new AccountStore(new FileAccountStorageBackend(filePath));
    const storeB = new AccountStore(new FileAccountStorageBackend(filePath));

    await Promise.all([
      storeA.update(async (data) => {
        await new Promise((r) => setTimeout(r, 30));
        return {
          ...data,
          accounts: { ...data.accounts, alpha: makeOAuthCredential("acc-alpha") },
        };
      }),
      storeB.update(async (data) => {
        await new Promise((r) => setTimeout(r, 15));
        return {
          ...data,
          accounts: { ...data.accounts, beta: makeOAuthCredential("acc-beta") },
        };
      }),
    ]);

    const final = await storeA.readAsync();
    assert.ok(final.accounts.alpha, "alpha should be preserved");
    assert.ok(final.accounts.beta, "beta should be preserved");
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
  });

  it("recovers automatically from a stale .lock directory", async () => {
    const tmp = makeTempDir();
    cleanups.push(tmp.cleanup);
    const filePath = join(tmp.dir, ACCOUNTS_FILE);
    const lockPath = `${filePath}.lock`;

    writeFileSync(filePath, JSON.stringify({ version: 1, accounts: {} }), { mode: 0o600 });
    mkdirSync(lockPath);
    const staleDate = new Date(Date.now() - 60_000);
    utimesSync(lockPath, staleDate, staleDate);

    const store = new AccountStore(new FileAccountStorageBackend(filePath));

    const updated = await store.update((data) => ({
      ...data,
      accounts: { recovered: makeOAuthCredential("acc-recovered") },
    }));

    assert.ok(updated.accounts.recovered);
    assert.equal(existsSync(lockPath), false);
  });

  it("rejects symbolic links via O_NOFOLLOW / lstat guard", async () => {
    const tmp = makeTempDir();
    cleanups.push(tmp.cleanup);
    const realFile = join(tmp.dir, "real.json");
    const symlinkFile = join(tmp.dir, ACCOUNTS_FILE);
    writeFileSync(realFile, JSON.stringify({ version: 1, accounts: {} }), { mode: 0o600 });
    symlinkSync(realFile, symlinkFile);

    const backend = new FileAccountStorageBackend(symlinkFile);
    await assert.rejects(() => backend.readAsync(async (raw) => raw), /must be a regular file/i);
  });

  it("never imports or edits credentials outside its own store", async () => {
    const tmp = makeTempDir();
    cleanups.push(tmp.cleanup);
    setTestAgentDir(tmp.dir);
    const other = ["auth.json", "pi-accounts.json", "pi-codex-accounts.json"].map((name) => join(tmp.dir, name));
    const raw = JSON.stringify({ version: 1, accounts: { work: makeOAuthCredential("other") } });
    for (const file of other) writeFileSync(file, raw, { mode: 0o600 });
    const store = new AccountStore();
    assert.deepEqual(Object.keys((await store.readAsync()).accounts), []);
    assert.equal(existsSync(join(tmp.dir, ACCOUNTS_FILE)), false);
    await store.write({ version: 1, accounts: { work: makeOAuthCredential("mine") } });
    for (const file of other) assert.equal(readFileSync(file, "utf8"), raw);
  });

  it("does not let a cancelled waiter break ordering across stores sharing a backend", async () => {
    const backend = new InMemoryAccountStorageBackend();
    const first = new AccountStore(backend), second = new AccountStore(backend);
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writing = first.update(async (data) => {
      await gate;
      return { ...data, accounts: { work: makeOAuthCredential("work") } };
    });
    const cancelled = second.readAsync(controller.signal);
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    const reading = second.readAsync();
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await writing;
    assert.ok((await reading).accounts.work);
  });

  it("keeps prototype property names as ordinary accounts", async () => {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    await store.update((data) => {
      data.accounts.__proto__ = makeOAuthCredential("own");
      return data;
    });
    const { accounts } = await store.readAsync();
    assert.equal(Object.getPrototypeOf(accounts), null);
    assert.equal(accounts.__proto__.accountId, "own");
    assert.equal(accounts.constructor, undefined);
  });

  it("rejects untyped credentials, API keys and whitespace-padded account names", () => {
    const untyped = { ...makeOAuthCredential("a"), type: undefined };
    assert.throws(() => parseAccountsData(JSON.stringify({ version: 1, accounts: { a: untyped } })), /type must be oauth/);
    const parse = (accounts: unknown) => parseAccountsData(JSON.stringify({ version: 1, accounts }));
    assert.throws(() => parse({ bad: { type: "api_key", key: "sk-test" } }), /credential type must be oauth/i);
    assert.throws(() => parse({ " padded ": makeOAuthCredential("acc-padded") }), /bad account name/i);
  });
});
