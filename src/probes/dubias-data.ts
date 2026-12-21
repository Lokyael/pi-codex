import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadDetector } from "lmfpd-sdk";
import { abortError, createTimeoutScope, raceWithSignal } from "../shared/async.ts";
import { readBoundedResponseBytes } from "../shared/http.ts";
import {
  ensurePrivateDirectory,
  pathEntryExists,
  readPrivateRegularFileBytes,
  watchDirectoryEntry,
  withAsyncPathLock,
  writePrivateFile,
} from "../shared/storage.ts";
import { errorMessage, isRecord } from "../shared/values.ts";

const decompressZstd = promisify(zstdDecompress);

export const DUBIAS_DATA_DIR_NAME = "pi-codex-dubias";
const BUNDLE_FILE = "unified_bank.json";
const DETECTOR_FILE = "shared_detector.bin";
const META_FILE = "meta.json";

const DATA_SCHEMA = "lmfpd-data-v1";
const DETECTOR_SCHEMA = "shared-detector-v2";
const MAX_BUNDLE_BYTES = 512 * 1024;
const MAX_PART_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DETECTOR_BYTES = 32 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const STALE_SNAPSHOT_MS = 60 * 60_000;
const TEMP_SNAPSHOT_RE = /^\.dubias-snap-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const PART_NAME_RE = /^[A-Za-z0-9._-]+\.zst$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;

export const PINNED_DUBIAS_DATA = {
  packageVersion: "0.0.1797796594110",
  builtAt: "2026-12-18T17:45:14.810Z",
  sha256: "fcb574e118f6ed1a5d60594284125d9fa9c69ff1dc286b7b94fd7bf162646fd2",
  compressedBytes: 7_483_923,
  sources: [
    "https://lm.ikale.io/data/",
    "https://cdn.jsdmirror.com/npm/lmfpd-data@0.0.1797796594110/",
  ],
} as const;

export const UPDATE_DUBIAS_SOURCES = [
  "https://lm.ikale.io/data/",
  "https://cdn.jsdmirror.com/npm/lmfpd-data@latest/",
] as const;

export type LocalDubiasData = {
  dir: string;
  builtAt: string;
  sha256: string;
  modelCount: number;
  fetchedAt?: number;
};

export type VerifiedDubiasBytes = LocalDubiasData & {
  bundleBytes: Uint8Array;
  detectorBytes: Uint8Array;
};

export type DubiasManifestPreview = {
  source: string;
  builtAt: string;
  sha256: string;
  modelCount: number;
  compressedBytes?: number;
};

type BundleManifest = {
  schema: string;
  detector_schema: string;
  built_at: string;
  models: unknown[];
  files: { [DETECTOR_FILE]: { parts: string[]; sha256: string; bytes?: number } };
};

export function defaultDubiasDir(agentDir?: string): string {
  return join(agentDir ?? getAgentDir(), DUBIAS_DATA_DIR_NAME);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isAllowedHttpsSource(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && value.endsWith("/");
  } catch {
    return false;
  }
}

function normalizeDir(dir: string): string {
  return resolve(dir);
}

function assertNotSymlinkDirectory(dir: string, tightenMode = false): boolean {
  try {
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Dubias data path must be a real directory: ${dir}`);
    }
    if (tightenMode && (info.mode & 0o777) !== 0o700) {
      let fd: number | undefined;
      try {
        fd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
        const stat = fstatSync(fd);
        if (!stat.isDirectory()) throw new Error(`Dubias data path must be a real directory: ${dir}`);
        if ((stat.mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    return true;
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function parseBundle(bytes: Uint8Array): BundleManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("Invalid Dubias bundle manifest JSON.");
  }
  if (!isRecord(parsed) || parsed.schema !== DATA_SCHEMA || parsed.detector_schema !== DETECTOR_SCHEMA) {
    throw new Error("Unsupported Dubias reference data schema.");
  }
  if (typeof parsed.built_at !== "string" || !parsed.built_at || parsed.built_at.length > 96 || !Array.isArray(parsed.models)) {
    throw new Error("Malformed Dubias bundle metadata.");
  }
  const files = parsed.files;
  if (!isRecord(files) || !isRecord(files[DETECTOR_FILE])) {
    throw new Error("Dubias bundle is missing detector metadata.");
  }
  const detector = files[DETECTOR_FILE];
  if (
    typeof detector.sha256 !== "string" ||
    !SHA256_RE.test(detector.sha256) ||
    !Array.isArray(detector.parts) ||
    detector.parts.length === 0 ||
    detector.parts.length > 32 ||
    !detector.parts.every((part) => typeof part === "string" && PART_NAME_RE.test(part) && !part.includes(".."))
  ) {
    throw new Error("Invalid Dubias detector metadata or chunk list.");
  }
  if (
    detector.bytes !== undefined &&
    (typeof detector.bytes !== "number" || !Number.isSafeInteger(detector.bytes) || detector.bytes <= 0 || detector.bytes > MAX_TOTAL_COMPRESSED_BYTES)
  ) {
    throw new Error("Invalid Dubias detector compressed byte count.");
  }
  return parsed as unknown as BundleManifest;
}

function cleanupStaleSnapshots(parent: string, now: number): void {
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!TEMP_SNAPSHOT_RE.test(name)) continue;
    const candidate = join(parent, name);
    try {
      const info = lstatSync(candidate);
      if (!info.isSymbolicLink() && info.isDirectory() && now - info.mtimeMs >= STALE_SNAPSHOT_MS) {
        rmSync(candidate, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup of orphaned snapshots.
    }
  }
}

function readOptionalFetchedAt(normalizedDir: string, expectedSha: string, tightenMode: boolean): number | undefined {
  try {
    const meta = JSON.parse(new TextDecoder().decode(
      readPrivateRegularFileBytes(join(normalizedDir, META_FILE), { maxBytes: 16 * 1024, tightenMode }),
    ));
    if (isRecord(meta) && meta.sha256 === expectedSha && typeof meta.fetchedAt === "number" && Number.isFinite(meta.fetchedAt)) {
      return meta.fetchedAt;
    }
  } catch {
    // Optional metadata.
  }
  return undefined;
}

function readVerifiedDubiasBytesInternal(dir: string, tightenMode: boolean): VerifiedDubiasBytes | undefined {
  try {
    const normalized = normalizeDir(dir);
    if (!assertNotSymlinkDirectory(normalized, tightenMode)) return undefined;
    const bundleBytes = readPrivateRegularFileBytes(join(normalized, BUNDLE_FILE), { maxBytes: MAX_BUNDLE_BYTES, tightenMode });
    const detectorBytes = readPrivateRegularFileBytes(join(normalized, DETECTOR_FILE), { maxBytes: MAX_DETECTOR_BYTES, tightenMode });
    const bundle = parseBundle(bundleBytes);
    const expected = bundle.files[DETECTOR_FILE].sha256;
    const actual = sha256Hex(detectorBytes);
    if (actual !== expected) return undefined;
    const fetchedAt = readOptionalFetchedAt(normalized, actual, tightenMode);
    return { dir: normalized, builtAt: bundle.built_at, sha256: actual, modelCount: bundle.models.length, fetchedAt, bundleBytes, detectorBytes };
  } catch {
    return undefined;
  }
}

export function readVerifiedDubiasBytes(dir = defaultDubiasDir()): VerifiedDubiasBytes | undefined {
  return readVerifiedDubiasBytesInternal(dir, true);
}

/** Serialize reading and tightening against concurrent Dubias directory swaps. */
export async function readVerifiedDubiasBytesAsync(
  dir = defaultDubiasDir(),
  signal?: AbortSignal,
): Promise<VerifiedDubiasBytes | undefined> {
  signal?.throwIfAborted();
  const normalized = normalizeDir(dir);
  const lockPath = `${normalized}.tx`;
  try {
    // Avoid creating parent directories or lock artifacts for missing paths or symlinks.
    if (!assertNotSymlinkDirectory(normalized, false) && !pathEntryExists(`${lockPath}.lock`) && !assertNotSymlinkDirectory(normalized, false)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return withAsyncPathLock(
    lockPath,
    signal,
    async () => readVerifiedDubiasBytesInternal(normalized, true),
    { maxDelayMs: 5_000, tightenParent: false },
  );
}

export function watchDubiasMeta(dir: string | undefined, onChange: () => void): (() => void) | undefined {
  try {
    return watchDirectoryEntry(normalizeDir(dir ?? defaultDubiasDir()), onChange);
  } catch {
    return undefined;
  }
}

export function readLocalDubiasMeta(dir = defaultDubiasDir()): LocalDubiasData | undefined {
  try {
    const normalized = normalizeDir(dir);
    if (!assertNotSymlinkDirectory(normalized, false)) return undefined;
    const detectorInfo = lstatSync(join(normalized, DETECTOR_FILE));
    if (!detectorInfo.isFile() || detectorInfo.isSymbolicLink()) return undefined;
    const bundle = parseBundle(
      readPrivateRegularFileBytes(join(normalized, BUNDLE_FILE), { maxBytes: MAX_BUNDLE_BYTES, tightenMode: false }),
    );
    const expected = bundle.files[DETECTOR_FILE].sha256;
    const fetchedAt = readOptionalFetchedAt(normalized, expected, false);
    return {
      dir: normalized,
      builtAt: bundle.built_at,
      sha256: expected,
      modelCount: bundle.models.length,
      fetchedAt,
    };
  } catch {
    return undefined;
  }
}

export function readLocalDubiasData(dir = defaultDubiasDir()): LocalDubiasData | undefined {
  const verified = readVerifiedDubiasBytesInternal(dir, false);
  if (!verified) return undefined;
  const { bundleBytes: _b, detectorBytes: _d, ...meta } = verified;
  return meta;
}

/** Write verified bytes to a private temporary snapshot directory for TOCTOU-free SDK loading. */
export function writeTempDubiasSnapshot(verified: VerifiedDubiasBytes, now = Date.now()): string {
  const parent = dirname(verified.dir);
  ensurePrivateDirectory(parent, false);
  cleanupStaleSnapshots(parent, now);
  const snapshotDir = join(parent, `.dubias-snap-${randomUUID()}`);
  ensurePrivateDirectory(snapshotDir);
  try {
    writePrivateFile(join(snapshotDir, BUNDLE_FILE), verified.bundleBytes);
    writePrivateFile(join(snapshotDir, DETECTOR_FILE), verified.detectorBytes);
    return snapshotDir;
  } catch (error) {
    rmSync(snapshotDir, { recursive: true, force: true });
    throw error;
  }
}

async function fetchBoundedBytes(
  url: string,
  maxBytes: number,
  signal: AbortSignal,
  fetchFn: typeof fetch,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
): Promise<Uint8Array> {
  if (signal.aborted) throw abortError();
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error("Refusing non-HTTPS Dubias data URL.");
  }
  const scope = createTimeoutScope(signal, timeoutMs);
  try {
    const response = await raceWithSignal(
      fetchFn(url, { method: "GET", redirect: "error", signal: scope.signal }),
      scope.signal,
    );
    if (response.redirected) throw new Error("Refusing redirected Dubias data response.");
    if (!response.ok) throw new Error(`HTTP ${response.status} while fetching Dubias data.`);
    const { bytes } = await readBoundedResponseBytes(response, maxBytes, false, "Dubias data", scope.signal);
    return bytes;
  } catch (error) {
    if (scope.timedOut() && !signal.aborted) {
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s while fetching Dubias data.`);
    }
    if (signal.aborted) throw abortError();
    throw error;
  } finally {
    scope.dispose();
  }
}

async function fetchFromSources<T>(
  sources: readonly string[],
  signal: AbortSignal,
  description: string,
  attempt: (source: string) => Promise<T>,
): Promise<T> {
  const errors: string[] = [];
  for (const source of sources) {
    signal.throwIfAborted();
    if (!isAllowedHttpsSource(source)) {
      errors.push("invalid source URL");
      continue;
    }
    try {
      return await attempt(source);
    } catch (error) {
      if (signal.aborted) throw abortError();
      errors.push(`${new URL(source).host}: ${errorMessage(error)}`);
    }
  }
  throw new Error(`Could not ${description} (${errors.join("; ")}).`);
}

async function fetchBundle(
  source: string,
  signal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<{ bundleBytes: Uint8Array; bundle: BundleManifest }> {
  const bundleBytes = await fetchBoundedBytes(`${source}bundle.json`, MAX_BUNDLE_BYTES, signal, fetchFn, 15_000);
  return { bundleBytes, bundle: parseBundle(bundleBytes) };
}

export async function fetchDubiasManifest(options: {
  signal: AbortSignal;
  fetchFn?: typeof fetch;
  sources?: readonly string[];
}): Promise<DubiasManifestPreview> {
  const fetchFn = options.fetchFn ?? fetch;
  const sources = options.sources ?? UPDATE_DUBIAS_SOURCES;
  return fetchFromSources(sources, options.signal, "fetch Dubias manifest", async (source) => {
    const { bundle } = await fetchBundle(source, options.signal, fetchFn);
    const detector = bundle.files[DETECTOR_FILE];
    return {
      source,
      builtAt: bundle.built_at,
      sha256: detector.sha256,
      modelCount: bundle.models.length,
      compressedBytes: detector.bytes,
    };
  });
}

function swapDirectoryWithRollback(stagedDir: string, targetDir: string): void {
  const backupDir = `${targetDir}.old-${randomUUID()}`;
  const hadTarget = assertNotSymlinkDirectory(targetDir);
  if (hadTarget) renameSync(targetDir, backupDir);
  try {
    renameSync(stagedDir, targetDir);
  } catch (error) {
    if (hadTarget) {
      try { renameSync(backupDir, targetDir); } catch { /* leave backup for recovery */ }
    }
    throw error;
  }
  if (hadTarget) {
    try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* swap already succeeded */ }
  }
}

export async function downloadDubiasData(options: {
  dir?: string;
  signal: AbortSignal;
  fetchFn?: typeof fetch;
  sources?: readonly string[];
  expectedSha256: string;
  validateStaged?: (stagedDir: string) => Promise<void>;
  now?: () => number;
}): Promise<LocalDubiasData> {
  if (!SHA256_RE.test(options.expectedSha256)) {
    throw new Error("A valid expected SHA-256 digest is required to download Dubias reference data.");
  }
  const dir = normalizeDir(options.dir ?? defaultDubiasDir());
  assertNotSymlinkDirectory(dir);
  const fetchFn = options.fetchFn ?? fetch;
  const sources = options.sources ?? PINNED_DUBIAS_DATA.sources;
  const expectedSha256 = options.expectedSha256;
  const validateStaged = options.validateStaged ?? (async (stagedDir) => {
    await loadDetector({ source: stagedDir });
  });
  const now = options.now ?? (() => Date.now());
  const verified = await fetchFromSources(sources, options.signal, "download Dubias reference data", async (source) => {
    const { bundleBytes, bundle } = await fetchBundle(source, options.signal, fetchFn);
    const file = bundle.files[DETECTOR_FILE];
    if (file.sha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch against expected digest (${file.sha256.slice(0, 12)}).`);
    }
    const totalBudget = Math.min(MAX_TOTAL_COMPRESSED_BYTES, file.bytes ?? MAX_TOTAL_COMPRESSED_BYTES);
    let compressedTotal = 0;
    const parts: Uint8Array[] = [];
    for (const part of file.parts) {
      const remaining = totalBudget - compressedTotal;
      if (remaining <= 0) throw new Error("Dubias data exceeded total compressed size limit.");
      const chunk = await fetchBoundedBytes(
        `${source}chunks/${part}`,
        Math.min(MAX_PART_BYTES, remaining),
        options.signal,
        fetchFn,
      );
      compressedTotal += chunk.byteLength;
      parts.push(chunk);
    }
    const compressed = Buffer.concat(parts, compressedTotal);
    const decompressed = await raceWithSignal(
      decompressZstd(compressed, { maxOutputLength: MAX_DETECTOR_BYTES }),
      options.signal,
    );
    const actualSha = sha256Hex(decompressed);
    if (actualSha !== expectedSha256) {
      throw new Error(`Detector SHA-256 verification failed (${actualSha.slice(0, 12)}).`);
    }
    return { bundle, bundleBytes, decompressed, actualSha };
  });
  const { bundle, bundleBytes, decompressed, actualSha } = verified;
  const fetchedAt = now();
  // Commit outside the mirror retry loop so local lock/validation/disk failures never trigger re-downloads.
  return await withAsyncPathLock(`${dir}.tx`, options.signal, async (check) => {
    assertNotSymlinkDirectory(dir);
    const stagedDir = `${dir}.staging-${randomUUID()}`;
    try {
      ensurePrivateDirectory(stagedDir);
      writePrivateFile(join(stagedDir, DETECTOR_FILE), decompressed);
      writePrivateFile(join(stagedDir, BUNDLE_FILE), bundleBytes);
      writePrivateFile(join(stagedDir, META_FILE), `${JSON.stringify({
        builtAt: bundle.built_at,
        sha256: actualSha,
        modelCount: bundle.models.length,
        fetchedAt,
      }, null, 2)}\n`);
      await validateStaged(stagedDir);
      check();
      swapDirectoryWithRollback(stagedDir, dir);
      return { dir, builtAt: bundle.built_at, sha256: actualSha, modelCount: bundle.models.length, fetchedAt };
    } finally {
      try { rmSync(stagedDir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
    }
  }, { maxDelayMs: 5_000, tightenParent: false });
}
