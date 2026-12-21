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
  readSync,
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
      const { result, next } = mutator(this.readCurrent(true));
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
    ensurePrivateDirectory(dirname(this.filePath));
    return this.transaction(mutator, signal);
  }

  private async transaction<T>(
    mutate: (raw: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T> {
    return withAsyncPathLock(this.filePath, signal, async (check) => {
      const { result, next } = await mutate(this.readCurrent(true));
      check();
      if (next !== undefined) this.writePrivate(next);
      check();
      return result;
    });
  }

  /** Outside a transaction only for stale-tolerant display (never modifies permissions). */
  readSnapshot(): string | undefined {
    return this.readCurrent(false);
  }

  private readCurrent(tightenMode: boolean): string | undefined {
    this.checkConflict();
    return pathEntryExists(this.filePath) ? readPrivateRegularFile(this.filePath, tightenMode) : undefined;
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
    return watchDirectoryEntry(this.filePath, onWrite);
  }

  private fileOrLockExistsForRead(): boolean {
    if (pathEntryExists(this.filePath)) return true;
    if (pathEntryExists(`${this.filePath}.lock`)) return true;
    // Close the publication race between checking the file and its lock.
    return pathEntryExists(this.filePath);
  }

  private ensureParentDirectory(): void {
    ensurePrivateDirectory(dirname(this.filePath));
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
      writePrivateFile(tempPath, contents);
      renameSync(tempPath, this.filePath);
      chmodSync(this.filePath, 0o600);
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
}

export function pathEntryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

export function watchDirectoryEntry(targetPath: string, onWrite: () => void): () => void {
  const name = basename(targetPath);
  let pending: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(dirname(targetPath), { persistent: false }, (event, filename) => {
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

export function ensurePrivateDirectory(dir: string, tightenExisting = true): void {
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (tightenExisting || created !== undefined) chmodSync(dir, 0o700);
}

export function writePrivateFile(filePath: string, contents: Uint8Array | string): void {
  writeFileSync(filePath, contents, { mode: 0o600, flag: "wx" });
  chmodSync(filePath, 0o600);
}

export async function withAsyncPathLock<T>(
  targetPath: string,
  signal: AbortSignal | undefined,
  fn: (check: () => void) => Promise<T>,
  options: { maxDelayMs?: number; tightenParent?: boolean } = {},
): Promise<T> {
  signal?.throwIfAborted();
  ensurePrivateDirectory(dirname(targetPath), options.tightenParent !== false);
  let compromised: Error | undefined;
  const maxDelayMs = options.maxDelayMs ?? ASYNC_LOCK_MAX_TIMEOUT_MS;
  let delayMs = ASYNC_LOCK_MIN_TIMEOUT_MS;
  let release: (() => Promise<void>) | undefined;
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      release = await lockfile.lock(targetPath, {
        realpath: false,
        stale: ASYNC_LOCK_STALE_MS,
        onCompromised: (error) => { compromised = error; },
      });
      if (!signal?.aborted) break;
      await release().catch(() => undefined);
      release = undefined;
      signal.throwIfAborted();
    } catch (error) {
      if (!isLockHeldError(error) || attempt >= ASYNC_LOCK_RETRIES) throw error;
      await abortableDelay(Math.min(delayMs * (1 + Math.random()), maxDelayMs), signal);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
  const check = () => {
    if (compromised) throw compromised;
    signal?.throwIfAborted();
  };
  try {
    check();
    return await fn(check);
  } finally {
    await release?.().catch(() => undefined);
  }
}

export function readPrivateRegularFileBytes(
  filePath: string,
  options: { maxBytes?: number; tightenMode?: boolean } = {},
): Uint8Array {
  const { maxBytes, tightenMode = true } = options;
  const info = lstatSync(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Storage path must be a regular file: ${filePath}`);
  }
  let descriptor: number | undefined;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) {
      throw new Error(`Storage path must be a regular file: ${filePath}`);
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw new Error(`Storage file exceeds size limit: ${filePath}`);
    }
    if (tightenMode && (stat.mode & 0o777) !== 0o600) fchmodSync(descriptor, 0o600);
    if (maxBytes === undefined) return readFileSync(descriptor);
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    let total = 0;
    while (true) {
      const read = readSync(descriptor, buf, 0, Math.min(buf.length, maxBytes + 1 - total), null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) throw new Error(`Storage file exceeds size limit: ${filePath}`);
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function readPrivateRegularFile(filePath: string, tightenMode: boolean): string {
  return Buffer.from(readPrivateRegularFileBytes(filePath, { tightenMode })).toString("utf8");
}

function isLockHeldError(error: unknown): error is NodeJS.ErrnoException {
  return isNodeError(error) && error.code === "ELOCKED";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
