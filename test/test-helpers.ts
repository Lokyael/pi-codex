import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CodexBackendPayload, quotaKey } from "../src/quota/client.ts";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { CodexProviderAdapter, ProviderOwnedOAuth } from "../src/accounts/oauth.ts";
import type { AccountStorageBackend, StorageLockResult } from "../src/shared/storage.ts";

export class InMemoryAccountStorageBackend implements AccountStorageBackend {
  value?: string;

  async readAsync<T>(reader: (raw?: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const result = await reader(this.value);
    signal?.throwIfAborted();
    return result;
  }

  async withLockAsync<T>(mutate: (raw?: string) => Promise<StorageLockResult<T>>, signal?: AbortSignal): Promise<T> {
    const { result, next } = await this.readAsync(mutate, signal);
    signal?.throwIfAborted();
    if (next !== undefined) this.value = next;
    return result;
  }
}

export function makeTempDir(prefix = "pi-codex-test-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function makeJwtAccessToken(accountId: string, suffix = "sig"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: `user-${accountId}`,
      "https://api.openai.com/auth": {
        chatgpt_account_id: accountId,
      },
    }),
  ).toString("base64url");
  return `${header}.${payload}.${suffix}`;
}

export function makeOAuthCredential(
  accountId: string,
  overrides: Partial<OAuthCredential> = {},
): OAuthCredential {
  return {
    type: "oauth",
    access: makeJwtAccessToken(accountId),
    refresh: `refresh-${accountId}`,
    expires: Date.now() + 3_600_000,
    accountId,
    ...overrides,
  };
}

export function makeCodexUsagePayload(overrides: CodexBackendPayload = {}): CodexBackendPayload {
  const nowSec = Math.floor(Date.now() / 1_000);
  return {
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 18,
        limit_window_seconds: 5 * 3600,
        reset_at: nowSec + 2 * 3600 + 14 * 60,
      },
      secondary_window: {
        used_percent: 36,
        limit_window_seconds: 7 * 24 * 3600,
        reset_at: nowSec + 5 * 24 * 3600,
      },
    },
    rate_limit_reset_credits: {
      available_count: 1,
    },
    ...overrides,
  };
}

export function makeJsonResponse(
  body: unknown,
  init: { status?: number; statusText?: string; headers?: Record<string, string>; redirected?: boolean } = {},
): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const response = new Response(text, {
    status: init.status ?? 200,
    statusText: init.statusText ?? "OK",
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (init.redirected) {
    Object.defineProperty(response, "redirected", { value: true });
  }
  return response;
}

type MockModel = {
  id: string;
  name: string;
  provider: string;
  api: string;
  baseUrl: string;
  reasoning?: boolean;
};

export const codexModel: MockModel = {
  id: "gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "openai-codex", api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api", reasoning: true,
};
export const otherModel: MockModel = {
  id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic", api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
};

export function createMockPiHarness(options: {
  initialModel?: MockModel;
  models?: MockModel[];
  mode?: "tui" | "rpc" | "print" | "json";
  cwd?: string;
  sessionId?: string;
  parentSession?: string;
  selection?: [name: string, credential: OAuthCredential];
  settings?: { defaultProvider?: string; defaultModel?: string; defaultThinkingLevel?: string };
  initialEntries?: Array<{ type: string; customType?: string; data?: unknown }>;
} = {}) {
  const models = options.models ?? [{ ...codexModel }, { ...otherModel }];

  const entries = [...(options.initialEntries ?? [])];
  if (options.selection) {
    const [account, credential] = options.selection;
    entries.push({ type: "custom", customType: "pi-codex-selection",
      data: { version: 1, sessionId: options.sessionId ?? "session-1", account, key: quotaKey(credential) } });
  }
  const runtimeApiKeys = new Map<string, string>();
  const registeredProviders = new Map<string, Record<string, unknown>>();
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; value: string | undefined }> = [];
  const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>();
  const listeners = new Map<string, Array<(event: any, ctx: any) => any>>();
  const thinkingLevels: string[] = [];
  const setModelCalls: MockModel[] = [];
  let abortCount = 0;
  let idleState = true;

  const sessionManager = {
    getSessionId: () => options.sessionId ?? "session-1",
    getHeader: () => ({
      type: "session",
      version: 3,
      id: options.sessionId ?? "session-1",
      timestamp: "",
      cwd: options.cwd ?? "/tmp",
      ...(options.parentSession !== undefined ? { parentSession: options.parentSession } : {}),
    }),
    getEntries: () => [...entries],
    getBranch: () => [...entries],
    appendCustomEntry: (customType: string, data?: unknown) => {
      entries.push({ type: "custom", customType, data });
      return `entry-${entries.length}`;
    },
  };

  const modelRegistry = {
    getRegisteredNativeProvider: () => undefined,
    getAll: () => models,
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    getProvider: (provider: string) => {
      const cfg = registeredProviders.get(provider);
      return { baseUrl: cfg?.baseUrl as string | undefined, getModels: () => models.filter((m) => m.provider === provider) };
    },
    getRegisteredProviderConfig: (provider: string) => registeredProviders.get(provider),
    registerProvider: (provider: string, config: Record<string, unknown>) => {
      registeredProviders.set(provider, config);
    },
    unregisterProvider: (provider: string) => {
      registeredProviders.delete(provider);
    },
    runtime: {
      setRuntimeApiKey: (provider: string, apiKey: string) => { runtimeApiKeys.set(provider, apiKey); },
      removeRuntimeApiKey: (provider: string) => { runtimeApiKeys.delete(provider); },
    },
    getApiKeyForProvider: async (provider: string) => runtimeApiKeys.get(provider),
    getApiKeyAndHeaders: async (model: MockModel) => {
      const apiKey = runtimeApiKeys.get(model.provider);
      return { ok: true as const, apiKey, headers: {} as Record<string, string | null>, baseUrl: model.baseUrl };
    },
  };

  const ui = {
    notify: (message: string, level = "info") => {
      notifications.push({ message, level });
    },
    setStatus: (key: string, value: string | undefined) => {
      statuses.push({ key, value });
    },
    confirm: async () => true,
    input: async () => undefined as string | undefined,
    select: async (_title: string, _options: string[]) => undefined as string | undefined,
    custom: async (_factory: any): Promise<unknown> => ({ ok: false, error: new Error("Login cancelled") }),
  };

  const ctx = {
    mode: options.mode ?? "tui",
    hasUI: true,
    cwd: options.cwd ?? "/tmp",
    sessionManager,
    modelRegistry,
    ui,
    model: options.initialModel,
    signal: undefined as AbortSignal | undefined,
    waitForIdle: async () => {},
    isIdle: () => idleState,
    abort: () => {
      abortCount += 1;
    },
  };

  const emit = async (eventName: string, event: any = eventName === "session_start" ? { reason: "startup" } : {}, customCtx: any = ctx) => {
    const handlers = listeners.get(eventName) ?? [];
    let result: unknown;
    for (const handler of handlers) {
      const handlerResult = await handler(event, customCtx);
      if (handlerResult !== undefined) {
        result = handlerResult;
        if (eventName.startsWith("session_before_") && (result as { cancel?: boolean })?.cancel) return result;
      }
    }
    return result;
  };

  const pi = {
    getSettings: () => options.settings ?? {},
    appendEntry: sessionManager.appendCustomEntry,
    on: (eventName: string, handler: (event: any, ctx: any) => any) => {
      const list = listeners.get(eventName) ?? [];
      list.push(handler);
      listeners.set(eventName, list);
    },
    registerCommand: (name: string, def: { description: string; handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, def);
    },
    setModel: async (model: MockModel) => {
      setModelCalls.push(model);
      ctx.model = model;
      await emit("model_select", { model }, ctx);
      return true;
    },
    setThinkingLevel: async (level: string) => {
      thinkingLevels.push(level);
    },
  };

  return {
    pi,
    ctx,
    emit,
    entries,
    runtimeApiKeys,
    registeredProviders,
    notifications,
    statuses,
    commands,
    thinkingLevels,
    setModelCalls,
    get abortCount() {
      return abortCount;
    },
    setIdle(value: boolean) {
      idleState = value;
    },
    lastStatus(key = "pi-codex") {
      return statuses.findLast((status) => status.key === key)?.value;
    },
  };
}

export function createMockCodexAdapter(
  oauthOverrides: Partial<ProviderOwnedOAuth> = {},
  invalidateConnections?: CodexProviderAdapter["invalidateConnections"],
): CodexProviderAdapter {
  const oauth: ProviderOwnedOAuth = {
    login: oauthOverrides.login ?? (async () => makeOAuthCredential("acc-login")),
    refresh:
      oauthOverrides.refresh ??
      (async (cred) => ({
        ...cred,
        access: makeJwtAccessToken((cred.accountId as string) ?? "acc-refreshed", `refreshed-${Date.now()}`),
        expires: Date.now() + 3_600_000,
      })),
    toAuth: oauthOverrides.toAuth ?? (async (cred) => ({ apiKey: cred.access })),
  };
  return {
    id: "openai-codex",
    displayName: "OpenAI Codex",
    oauth,
    invalidateConnections,
  };
}
