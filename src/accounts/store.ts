import { join } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type AccountStorageBackend, FileAccountStorageBackend, serializeStorage } from "../shared/storage.ts";
import { isRecord } from "../shared/values.ts";

export const ACCOUNTS_FILE = "pi-codex.json";
const ACCOUNT_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

type CodexAccountsData = {
  version: 1;
  accounts: Record<string, OAuthCredential>;
};

export class AccountStore {
  private readonly backend: AccountStorageBackend;

  constructor(backend: AccountStorageBackend = new FileAccountStorageBackend(join(getAgentDir(), ACCOUNTS_FILE))) {
    this.backend = backend;
  }

  readAsync(signal?: AbortSignal): Promise<CodexAccountsData> {
    return serializeStorage(this.backend, () => this.backend.readAsync(async (raw) => parseAccountsData(raw), signal), signal);
  }

  async write(data: CodexAccountsData): Promise<void> {
    await this.update(() => data);
  }

  update(
    mutator: (data: CodexAccountsData) => CodexAccountsData | Promise<CodexAccountsData>,
    signal?: AbortSignal,
  ): Promise<CodexAccountsData> {
    return serializeStorage(this.backend, () => this.backend.withLockAsync(async (current) => {
      const next = normalizeAccountsData(await mutator(parseAccountsData(current)));
      return { result: next, next: `${JSON.stringify(next, null, 2)}\n` };
    }, signal), signal);
  }
}

export function parseAccountName(input: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = input.trim();
  if (!name) return { ok: false, error: "Account name is required." };
  if (!ACCOUNT_NAME_RE.test(name)) {
    return {
      ok: false,
      error: "Account names must be 1-64 characters using letters, numbers, dot, underscore, or hyphen.",
    };
  }
  return { ok: true, name };
}

export function parseAccountsData(raw: string | undefined): CodexAccountsData {
  if (raw === undefined) return { version: 1, accounts: Object.create(null) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`Invalid accounts JSON. Fix or remove ${ACCOUNTS_FILE}.`);
  }
  return normalizeAccountsData(parsed);
}

function normalizeAccountsData(value: unknown): CodexAccountsData {
  if (!isRecord(value)) throw new Error("Invalid accounts data: expected an object.");
  if (value.version !== 1) throw new Error("Invalid accounts data: version must be 1.");
  if (!isRecord(value.accounts)) throw new Error("Invalid accounts data: accounts must be an object.");
  const accounts = Object.create(null) as Record<string, OAuthCredential>;
  for (const [name, credential] of Object.entries(value.accounts)) {
    const parsedName = parseAccountName(name);
    if (!parsedName.ok || parsedName.name !== name) {
      throw new Error(`Invalid accounts data: bad account name "${name}".`);
    }
    accounts[name] = normalizeStoredCredential(credential, name);
  }
  return { version: 1, accounts };
}

export function normalizeStoredCredential(value: unknown, accountName: string): OAuthCredential {
  const cloned = cloneJsonValue(value, new Set(), `${accountName} credential`);
  if (!isRecord(cloned)) {
    throw new Error(`Invalid accounts data: ${accountName} credential must be an object.`);
  }
  if (cloned.type !== "oauth") {
    throw new Error(`Invalid accounts data: ${accountName} credential type must be oauth.`);
  }
  if (typeof cloned.access !== "string" || !cloned.access) {
    throw new Error(`Invalid accounts data: ${accountName} credential is missing access token.`);
  }
  if (typeof cloned.refresh !== "string") {
    throw new Error(`Invalid accounts data: ${accountName} credential is missing refresh token.`);
  }
  if (typeof cloned.expires !== "number" || !Number.isFinite(cloned.expires)) {
    throw new Error(`Invalid accounts data: ${accountName} credential has invalid expiration.`);
  }
  return cloned as OAuthCredential;
}

function cloneJsonValue(value: unknown, seen: Set<object>, path: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    throw new Error(`Invalid accounts data: ${path} is not JSON-safe.`);
  }
  if (typeof value !== "object") {
    throw new Error(`Invalid accounts data: ${path} is not JSON-safe.`);
  }
  if (seen.has(value)) throw new Error(`Invalid accounts data: ${path} is not JSON-safe.`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry, index) => cloneJsonValue(entry, seen, `${path}[${index}]`));
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`Invalid accounts data: ${path} is not JSON-safe.`);
    }
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry === undefined) continue;
      result[key] = cloneJsonValue(entry, seen, `${path}.${key}`);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function getOwnCredential(accounts: Record<string, OAuthCredential>, name: string): OAuthCredential | undefined {
  return Object.hasOwn(accounts, name) ? accounts[name] : undefined;
}
