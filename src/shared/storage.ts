import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import lockfile from "proper-lockfile";
import { abortableDelay, raceWithSignal } from "./async.ts";

const SYNC_LOCK_TIMEOUT_MS = 200;
const SYNC_LOCK_RETRY_INTERVAL_MS = 20;
const ASYNC_LOCK_STALE_MS = 30_000;
const ASYNC_LOCK_RETRIES = 10;
const ASYNC_LOCK_MIN_TIMEOUT_MS = 100;
const ASYNC_LOCK_MAX_TIMEOUT_MS = 10_000;
const syncSleepState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

export type StorageLockResult<T> = {
  result: T;
  next?: string;
};

export interface AccountStorageBackend {
  watchWrites?(onWrite: () => void): () => void;
  readAsync<T>(reader: (current: string | undefined) => Promise<T>, signal?: AbortSignal): Promise<T>;
  withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T>;
}

const operationTails = new WeakMap<AccountStorageBackend, Promise<void>>();

/** Serialize callers sharing a backend. Cancelling a queued task must not let the next one overtake the active writer. */
export async function serializeStorage<T>(backend: AccountStorageBackend, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const previous = operationTails.get(backend) ?? Promise.resolve();
  let release!: () => void;
  const slot = new Promise<void>((resolve) => { release = resolve; });
  operationTails.set(backend, previous.then(() => slot));
  try {
    await (signal ? raceWithSignal(previous, signal) : previous);
    signal?.throwIfAborted();
    return await operation();
  } finally {
    release();
  }
}

export class FileAccountStorageBackend implements AccountStorageBackend {
  private readonly filePath: string;
  private readonly conflictingFile?: string;

  constructor(filePath: string, conflictingFile?: string) {
    this.filePath = filePath;
    this.conflictingFile = conflictingFile;
  }

  async readAsync<T>(reader: (current: string | undefined) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.checkConflict();
    if (!this.fileOrLockExistsForRead()) {
      const result = await reader(undefined);
      signal?.throwIfAborted();
      return result;
    }
    return this.transaction(async (raw) => ({ result: await reader(raw) }), signal);
  }

  withLock<T>(mutator: (current: string | undefined) => StorageLockResult<T>): T {
    this.ensureParentDirectory();
    const release = this.acquireLockSyncWithRetry();
    try {
      const { result, next } = mutator(this.readSnapshot());
      if (next !== undefined) this.writePrivate(next);
      return result;
    } finally {
      release();
    }
  }

  async withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    this.ensureParentDirectory();
    return this.transaction(mutator, signal);
  }

  private async transaction<T>(
    mutate: (raw: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T> {
    let compromised: Error | undefined;
    const release = await this.acquireLockAsync((error) => { compromised = error; }, signal);
    const check = () => {
      if (compromised) throw compromised;
      signal?.throwIfAborted();
    };
    try {
      check();
      const { result, next } = await mutate(this.readSnapshot());
      check();
      if (next !== undefined) this.writePrivate(next);
      check();
      return result;
    } finally {
      await release().catch(() => undefined);
    }
  }

  /** Outside a transaction only for stale-tolerant display. */
  readSnapshot(): string | undefined {
    this.checkConflict();
    return pathEntryExists(this.filePath) ? readPrivateRegularFile(this.filePath) : undefined;
  }

  /** Never start a second, independent budget or seat registry in an occupied directory. */
  private checkConflict(): void {
    const other = this.conflictingFile;
    if (other && (pathEntryExists(other) || pathEntryExists(`${other}.lock`))) {
      throw new Error(`Conflicting ${basename(other)}. Use an isolated Pi directory.`);
    }
  }

  /** Atomic writes replace the inode. Watch its parent and ignore lock/temp files and chmod on read. */
  watchWrites(onWrite: () => void): () => void {
    const name = basename(this.filePath);
    let pending: ReturnType<typeof setTimeout> | undefined;
    const watcher = watch(dirname(this.filePath), { persistent: false }, (event, filename) => {
      if (event !== "rename" || filename !== name || pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        onWrite();
      }, 75);
      pending.unref();
    });
    const close = () => {
      clearTimeout(pending);
      watcher.close();
    };
    watcher.on("error", close);
    return close;
  }

  private fileOrLockExistsForRead(): boolean {
    if (pathEntryExists(this.filePath)) return true;
    if (pathEntryExists(`${this.filePath}.lock`)) return true;
    // Close the publication race between checking the file and its lock.
    return pathEntryExists(this.filePath);
  }

  private ensureParentDirectory(): void {
    const parent = dirname(this.filePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
  }

  private async acquireLockAsync(onCompromised: (error: Error) => void, signal?: AbortSignal) {
    let delayMs = ASYNC_LOCK_MIN_TIMEOUT_MS;
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const release = await lockfile.lock(this.filePath, {
          realpath: false,
          stale: ASYNC_LOCK_STALE_MS,
          onCompromised,
        });
        if (!signal?.aborted) return release;
        await release().catch(() => undefined);
        signal.throwIfAborted();
      } catch (error) {
        if (!isLockHeldError(error) || attempt >= ASYNC_LOCK_RETRIES) throw error;
        await abortableDelay(Math.min(delayMs * (1 + Math.random()), ASYNC_LOCK_MAX_TIMEOUT_MS), signal);
        delayMs = Math.min(delayMs * 2, ASYNC_LOCK_MAX_TIMEOUT_MS);
      }
    }
  }

  private acquireLockSyncWithRetry(): () => void {
    const deadline = Date.now() + SYNC_LOCK_TIMEOUT_MS;
    while (true) {
      try {
        return lockfile.lockSync(this.filePath, { realpath: false });
      } catch (error) {
        if (!isLockHeldError(error)) throw error;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw error;
        Atomics.wait(syncSleepState, 0, 0, Math.min(SYNC_LOCK_RETRY_INTERVAL_MS, remainingMs));
      }
    }
  }

  private writePrivate(contents: string): void {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, contents, { mode: 0o600, flag: "wx" });
      chmodSync(tempPath, 0o600);
      renameSync(tempPath, this.filePath);
      chmodSync(this.filePath, 0o600);
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
}

function pathEntryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

function readPrivateRegularFile(filePath: string): string {
  const info = lstatSync(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Storage path must be a regular file: ${filePath}`);
  }
  let descriptor: number | undefined;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(descriptor).isFile()) {
      throw new Error(`Storage path must be a regular file: ${filePath}`);
    }
    fchmodSync(descriptor, 0o600);
    return readFileSync(descriptor, "utf8");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function isLockHeldError(error: unknown): error is NodeJS.ErrnoException {
  return isNodeError(error) && error.code === "ELOCKED";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
