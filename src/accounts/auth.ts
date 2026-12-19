import type { ModelAuth, OAuthCredential } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AccountStore, getOwnCredential, normalizeStoredCredential } from "./store.ts";
import { raceWithSignal } from "../shared/async.ts";
import { assertCodexEndpoint, assertCodexOrigins, verifyModelApiKeyAuth } from "./verification.ts";
import { errorMessage, hasOfficialCodexOrigin, quotaKey, verifiedAccountId } from "../quota/client.ts";
import { isRecord } from "../shared/values.ts";
import { isDeepStrictEqual } from "node:util";
import type { CodexProviderAdapter } from "./oauth.ts";

export const FAIL_CLOSED_API_KEY = "pi-codex-auth-failed";
const REFRESH_SKEW_MS = 5 * 60_000;
const DEFAULT_OAUTH_REFRESH_TIMEOUT_MS = 15_000;

type RuntimeAuthStorage = {
  setRuntimeApiKey(provider: string, apiKey: string): void | Promise<void>;
  removeRuntimeApiKey(provider: string): void | Promise<void>;
};

type RuntimeOverrideState = {
  appliedApiKey?: string;
  generation: number;
  mayHaveOverride: boolean;
  operationTail: Promise<void>;
};

type RuntimeOverrideSnapshot = {
  target: RuntimeAuthStorage;
  state: RuntimeOverrideState;
  generation: number;
};

type RuntimeProviderConfig = Parameters<ExtensionAPI["registerProvider"]>[1];

type VerifiedCredential = {
  accountName: string;
  access: string;
  key: string;
  operation: number;
  session: object;
};

export type EnsureActiveProviderAuthResult =
  | { status: "inactive" }
  | { status: "active"; accountName: string }
  | { status: "error"; accountName: string; message: string };

const INACTIVE = { status: "inactive" } as const;

type EnsureActiveOptions = {
  expectedKey?: string;
  refreshTimeoutMs?: number;
};

export class RuntimeAuthCoordinator {
  private readonly controller: RuntimeApiKeyController;
  private readonly overlay: RuntimeProviderOverlay;
  private availableModelIds: ReadonlySet<string> | undefined;
  private refreshController = new AbortController();
  private pendingCredential?: VerifiedCredential;
  private activeCredential?: VerifiedCredential;

  private readonly provider: CodexProviderAdapter;

  constructor(provider: CodexProviderAdapter) {
    this.provider = provider;
    this.controller = new RuntimeApiKeyController(provider.id);
    this.overlay = new RuntimeProviderOverlay(provider);
  }

  async ensureActive(
    ctx: ExtensionContext,
    store: AccountStore,
    active: string,
    now = Date.now(),
    ownerSignal?: AbortSignal,
    options: EnsureActiveOptions = {},
  ): Promise<EnsureActiveProviderAuthResult> {
    const cancelled = () => ownerSignal?.aborted;
    if (cancelled()) return INACTIVE;
    this.pendingCredential = undefined;
    const operation = this.overlay.beginOperation();
    const runtimeOverride = this.controller.begin(ctx);
    const operationSignal = this.beginRefreshOperation();
    const refreshSignal = ownerSignal ? AbortSignal.any([operationSignal, ownerSignal]) : operationSignal;
    const refreshTimeoutMs = options.refreshTimeoutMs ?? DEFAULT_OAUTH_REFRESH_TIMEOUT_MS;
    let credential: OAuthCredential | undefined;
    const fail = (error: unknown) => cancelled() ? INACTIVE :
      this.failClosed(ctx, operation, runtimeOverride, active, error, credential);
    const missing = () => fail(new Error(`${this.provider.displayName} account "${active}" is no longer available.`));

    const checkIdentity = (login: OAuthCredential) => {
      verifiedAccountId(login.access, login.accountId);
      if (options.expectedKey && quotaKey(login) !== options.expectedKey) {
        throw new Error("Account changed in another process. Select it again in /codex.");
      }
    };
    try {
      const state = await store.readAsync(refreshSignal);
      refreshSignal.throwIfAborted();
      credential = getOwnCredential(state.accounts, active);
      if (!credential) return missing();
      checkIdentity(credential);
      assertCodexOrigins(ctx);
    } catch (error) {
      return fail(error);
    }

    // Recheck both successful and failed OAuth operations. Only retry the same selection
    // when the store changed while waiting, and never supersede a newer operation.
    const recheck = async (): Promise<EnsureActiveProviderAuthResult | undefined> => {
      if (cancelled() || !this.overlay.isCurrent(operation)) return INACTIVE;
      let current;
      try {
        current = getOwnCredential((await store.readAsync(refreshSignal)).accounts, active);
      } catch (error) {
        return fail(error);
      }
      if (cancelled() || !this.overlay.isCurrent(operation)) return INACTIVE;
      if (!current || JSON.stringify(current) !== JSON.stringify(credential)) {
        return this.ensureActive(ctx, store, active, now, ownerSignal, options);
      }
    };

    if (credential.expires <= now + REFRESH_SKEW_MS) {
      try {
        const current = await store.update(
          async (latest) => {
            const latestCredential = getOwnCredential(latest.accounts, active);
            if (!latestCredential) return latest;
            checkIdentity(latestCredential);
            credential = latestCredential;
            if (latestCredential.expires > now + REFRESH_SKEW_MS) return latest;
            const timeoutSignal = AbortSignal.timeout(refreshTimeoutMs);
            const oauthSignal = AbortSignal.any([refreshSignal, timeoutSignal]);
            try {
              refreshSignal.throwIfAborted();
              const refreshed = await raceWithSignal(
                this.provider.oauth.refresh(latestCredential, oauthSignal),
                oauthSignal,
              );
              refreshSignal.throwIfAborted();
              checkIdentity(refreshed);
              latest.accounts[active] = refreshed;
              return latest;
            } catch (error) {
              if (!refreshSignal.aborted && (timeoutSignal.aborted || isTimeoutError(error))) {
                throw new Error(`${this.provider.displayName} OAuth refresh timed out after ${Math.round(refreshTimeoutMs / 1000)}s.`);
              }
              throw error;
            }
          },
          refreshSignal,
        );
        if (cancelled() || !this.overlay.isCurrent(operation)) return INACTIVE;
        credential = getOwnCredential(current.accounts, active);
        if (!credential) return missing();
      } catch (error) {
        return (await recheck()) ?? fail(error);
      }
    }

    let auth: ModelAuth;
    let runtimeApiKey: string;
    try {
      auth = await this.provider.oauth.toAuth(credential);
      runtimeApiKey = validateModelAuth(auth, this.provider);
      if (runtimeApiKey !== credential.access) throw new Error("Codex OAuth returned a different access token.");
    } catch (error) {
      return (await recheck()) ?? fail(error);
    }
    const superseded = await recheck();
    if (superseded) return superseded;

    try {
      refreshSignal.throwIfAborted();
      const availableModelIds = readAvailableModelIds(credential);
      assertCodexOrigins(ctx);
      if (!this.overlay.apply(ctx, operation, auth, availableModelIds)) return INACTIVE;
      // Resolve model-level routes with a harmless placeholder before installing a new secret.
      // Never resolve the inactive Pi login to perform this preflight.
      if (runtimeOverride?.state.appliedApiKey !== runtimeApiKey) {
        const bridge = await this.controller.apply(ctx, runtimeOverride, FAIL_CLOSED_API_KEY);
        if (bridge === "stale") return INACTIVE;
        if (bridge !== "applied") throw new Error("Could not verify Codex routing.");
        await verifyModelApiKeyAuth(ctx, { apiKey: FAIL_CLOSED_API_KEY }, refreshSignal, availableModelIds);
        refreshSignal.throwIfAborted();
        assertCodexOrigins(ctx);
      }
      const applied = await this.controller.apply(ctx, runtimeOverride, runtimeApiKey);
      if (applied === "stale") return INACTIVE;
      if (applied === "unavailable") {
        throw new Error(`Pi did not retain the runtime ${this.provider.displayName} credential.`);
      }
      refreshSignal.throwIfAborted();
      if (!this.overlay.isCurrent(operation)) return INACTIVE;
      await verifyModelApiKeyAuth(ctx, { ...auth, apiKey: runtimeApiKey }, refreshSignal, availableModelIds);
      refreshSignal.throwIfAborted();
      if (!this.overlay.isCurrent(operation)) return INACTIVE;
      // Keep only the verified access token and identity, never the refresh token.
      const login = normalizeStoredCredential(credential, active);
      checkIdentity(login);
      if (login.access !== runtimeApiKey) throw new Error("Codex login changed during activation.");
      this.availableModelIds = availableModelIds ? new Set(availableModelIds) : undefined;
      this.pendingCredential = {
        accountName: active, access: runtimeApiKey, key: quotaKey(login), operation, session: ctx.sessionManager,
      };
      return { status: "active", accountName: active };
    } catch (error) {
      return fail(error);
    }
  }

  isModelAvailable(modelId: string): boolean {
    return isSupportedCodexModel(modelId) && (!this.availableModelIds || this.availableModelIds.has(modelId));
  }

  getAppliedAuthIdentity(ctx: ExtensionContext, result: EnsureActiveProviderAuthResult): string {
    if (result.status === "inactive") return "inactive";
    if (result.status === "error") return `error:${result.accountName}`;
    const pending = this.pendingCredential;
    if (
      !pending ||
      pending.session !== ctx.sessionManager ||
      pending.accountName !== result.accountName ||
      !this.overlay.isCurrent(pending.operation)
    ) {
      throw new Error(`${this.provider.displayName} could not identify the credential applied to this session.`);
    }
    return `${pending.accountName}:${pending.access}`;
  }

  commitActiveCredential(ctx: ExtensionContext, result: EnsureActiveProviderAuthResult, activeIdentity: string): void {
    this.activeCredential = undefined;
    const pending = this.pendingCredential;
    this.pendingCredential = undefined;
    if (result.status !== "active" || !pending) return;
    if (pending.session !== ctx.sessionManager || pending.accountName !== result.accountName) return;
    if (!this.overlay.isCurrent(pending.operation)) return;
    if (activeIdentity !== `${pending.accountName}:${pending.access}`) return;
    this.activeCredential = pending;
  }

  getActiveVerifiedCredential(ctx: ExtensionContext) {
    const active = this.activeCredential;
    if (!active || active.session !== ctx.sessionManager || !this.overlay.isCurrent(active.operation)) return;
    const { accountName, access, key } = active;
    return { accountName, access, key };
  }

  private clearVerifiedCredential(): void {
    this.pendingCredential = undefined;
    this.activeCredential = undefined;
  }

  private beginRefreshOperation(): AbortSignal {
    this.refreshController.abort(new DOMException("Account operation superseded", "AbortError"));
    this.refreshController = new AbortController();
    return this.refreshController.signal;
  }

  async forceFailClosed(
    ctx: ExtensionContext,
    accountName: string,
    error: unknown,
    credential?: OAuthCredential,
  ): Promise<EnsureActiveProviderAuthResult> {
    return this.failClosed(
      ctx,
      this.overlay.beginOperation(),
      this.controller.begin(ctx),
      accountName,
      error,
      credential,
    );
  }

  invalidate(ctx: ExtensionContext): void {
    this.clearVerifiedCredential();
    this.overlay.beginOperation();
    this.controller.invalidate(ctx);
    this.refreshController.abort(new DOMException("Account refresh invalidated", "AbortError"));
    this.refreshController = new AbortController();
  }

  async clear(ctx: ExtensionContext): Promise<void> {
    this.clearVerifiedCredential();
    const operation = this.overlay.beginOperation();
    this.availableModelIds = undefined;
    await this.controller.clear(ctx);
    this.overlay.remove(ctx, operation);
  }

  private async failClosed(
    ctx: ExtensionContext,
    operation: number,
    runtimeOverride: RuntimeOverrideSnapshot | undefined,
    accountName: string,
    error: unknown,
    credential?: OAuthCredential,
  ): Promise<EnsureActiveProviderAuthResult> {
    if (!this.overlay.isCurrent(operation)) return INACTIVE;
    this.clearVerifiedCredential();
    let suffix = "";
    const availableModelIds = credential ? safelyReadAvailableModelIds(credential) : undefined;
    try {
      this.overlay.apply(ctx, operation, {}, availableModelIds);
    } catch {
      suffix = " Pi could not apply the fail-closed provider overlay.";
    }
    try {
      const applied = await this.controller.apply(ctx, runtimeOverride, FAIL_CLOSED_API_KEY);
      if (applied === "stale") return INACTIVE;
      if (applied === "unavailable") suffix += " Pi did not accept the fail-closed credential.";
    } catch {
      suffix += " Pi could not apply the fail-closed credential; provider turns will be aborted.";
    }
    if (!this.overlay.isCurrent(operation)) return INACTIVE;
    this.availableModelIds = availableModelIds ? new Set(availableModelIds) : undefined;
    const secrets = credential ? [credential.access, credential.refresh] : [];
    return { status: "error", accountName, message: errorMessage(error, secrets) + suffix };
  }
}

class RuntimeProviderOverlay {
  private generation = 0;
  private owned = false;
  private previous: RuntimeProviderConfig | undefined;
  private applied: RuntimeProviderConfig | undefined;
  private catalog?: () => NonNullable<RuntimeProviderConfig["models"]>;
  private lastPolicy?: { auth: ModelAuth; availableModelIds?: readonly string[] };

  private readonly provider: CodexProviderAdapter;

  constructor(provider: CodexProviderAdapter) {
    this.provider = provider;
  }

  beginOperation(): number {
    this.generation += 1;
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  apply(ctx: ExtensionContext, generation: number, auth: ModelAuth, availableModelIds?: readonly string[]): boolean {
    if (generation !== this.generation) return false;
    const current = ctx.modelRegistry.getRegisteredProviderConfig(this.provider.id);
    if (this.owned && !shallowConfigEqual(current, this.applied)) {
      this.reset();
      throw new Error(
        `${this.provider.displayName} provider configuration changed while pi-codex owned its auth overlay.`,
      );
    }
    const policy = { auth, availableModelIds };
    if (this.owned && isDeepStrictEqual(this.lastPolicy, policy)) return true;
    if (!this.owned) {
      if (ctx.modelRegistry.getRegisteredNativeProvider(this.provider.id)) {
        throw new Error("Cannot replace a custom native Codex provider.");
      }
      this.previous = current;
      // Capture the unfiltered provider, not its catalog or the registry's own overlay.
      const source = ctx.modelRegistry.getProvider(this.provider.id);
      const original = source ? [] : ctx.modelRegistry.getAll().filter((model) => model.provider === this.provider.id);
      this.catalog = () => (source?.getModels() ?? original).map(({ provider: _, ...model }) => model);
    }

    const next = this.buildConfig(auth, availableModelIds);
    this.replaceConfig(ctx, this.owned ? this.applied : current, next);
    this.owned = true;
    this.applied = next;
    this.lastPolicy = policy;
    return true;
  }

  remove(ctx: ExtensionContext, generation: number): void {
    if (generation !== this.generation || !this.owned) return;
    const current = ctx.modelRegistry.getRegisteredProviderConfig(this.provider.id);
    if (!shallowConfigEqual(current, this.applied)) {
      this.reset();
      return;
    }
    ctx.modelRegistry.unregisterProvider(this.provider.id);
    if (this.previous && Object.keys(this.previous).length > 0) {
      ctx.modelRegistry.registerProvider(this.provider.id, this.previous);
    }
    this.reset();
  }

  private buildConfig(auth: ModelAuth, availableModelIds?: readonly string[]): RuntimeProviderConfig {
    const next: RuntimeProviderConfig = { ...this.previous, apiKey: FAIL_CLOSED_API_KEY };
    if (auth.baseUrl) next.baseUrl = auth.baseUrl;
    if (auth.headers) next.headers = mergeConfigHeaders(this.previous?.headers, auth.headers);
    const allowed = availableModelIds ? new Set(availableModelIds) : undefined;
    const catalog = this.catalog!;
    const filter = (models: NonNullable<RuntimeProviderConfig["models"]>) => models
      .filter((model) => isSupportedCodexModel(model.id) && (!allowed || allowed.has(model.id)) &&
        hasOfficialCodexOrigin(model.baseUrl ?? next.baseUrl))
      .map((model) => (auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model));
    const base = catalog();
    next.baseUrl ??= base[0]?.baseUrl;
    next.models = filter(base);
    // Pi updates the underlying provider before invoking this hook, including local catalog restores.
    const previousRefresh = this.previous?.refreshModels;
    next.refreshModels = async (context) => filter(previousRefresh ? await previousRefresh(context) : catalog());
    return next;
  }

  private replaceConfig(
    ctx: ExtensionContext,
    fallback: RuntimeProviderConfig | undefined,
    next: RuntimeProviderConfig,
  ): void {
    ctx.modelRegistry.unregisterProvider(this.provider.id);
    try {
      ctx.modelRegistry.registerProvider(this.provider.id, next);
    } catch (error) {
      if (fallback && Object.keys(fallback).length > 0) {
        ctx.modelRegistry.registerProvider(this.provider.id, fallback);
      }
      throw error;
    }
  }

  private reset(): void {
    this.owned = false;
    this.previous = undefined;
    this.applied = undefined;
    this.catalog = undefined;
    this.lastPolicy = undefined;
  }
}

class RuntimeApiKeyController {
  private readonly states = new WeakMap<object, RuntimeOverrideState>();
  private readonly providerId: string;

  constructor(providerId: string) {
    this.providerId = providerId;
  }

  begin(ctx: ExtensionContext): RuntimeOverrideSnapshot | undefined {
    const target = getRuntimeAuthStorage(ctx);
    if (!target) return undefined;
    const state = this.getState(target);
    state.generation += 1;
    return { target, state, generation: state.generation };
  }

  async apply(
    ctx: ExtensionContext,
    snapshot: RuntimeOverrideSnapshot | undefined,
    apiKey: string,
  ): Promise<"applied" | "stale" | "unavailable"> {
    if (!(await this.set(snapshot, apiKey))) return "stale";
    if (await this.matches(ctx, apiKey)) return "applied";
    if (!(await this.set(snapshot, apiKey, true))) return "stale";
    return (await this.matches(ctx, apiKey)) ? "applied" : "unavailable";
  }

  invalidate(ctx: ExtensionContext): void {
    const target = getRuntimeAuthStorage(ctx);
    const state = target ? this.states.get(target) : undefined;
    if (state) state.generation += 1;
  }

  async clear(ctx: ExtensionContext): Promise<void> {
    const target = getRuntimeAuthStorage(ctx);
    if (!target) return;
    const state = this.states.get(target);
    if (!state) return;
    state.generation += 1;
    await enqueueMutation(state, async () => {
      if (!state.mayHaveOverride) return;
      await target.removeRuntimeApiKey(this.providerId);
      state.appliedApiKey = undefined;
      state.mayHaveOverride = false;
    });
  }

  private async matches(ctx: ExtensionContext, expected: string): Promise<boolean> {
    try {
      return (await ctx.modelRegistry.getApiKeyForProvider(this.providerId)) === expected;
    } catch {
      return false;
    }
  }

  private async set(snapshot: RuntimeOverrideSnapshot | undefined, apiKey: string, force = false): Promise<boolean> {
    if (!snapshot) throw new Error("This Pi version does not expose runtime provider authentication.");
    const { generation, state, target } = snapshot;
    return enqueueMutation(state, async () => {
      if (state.generation !== generation) return false;
      if (!force && state.appliedApiKey === apiKey) return true;
      state.appliedApiKey = undefined;
      state.mayHaveOverride = true;
      await target.setRuntimeApiKey(this.providerId, apiKey);
      state.appliedApiKey = apiKey;
      return state.generation === generation;
    });
  }

  private getState(target: object): RuntimeOverrideState {
    let state = this.states.get(target);
    if (!state) {
      state = { generation: 0, mayHaveOverride: false, operationTail: Promise.resolve() };
      this.states.set(target, state);
    }
    return state;
  }
}

const MIN_CODEX_MODEL_VERSION: readonly [number, number] = [6, 2];

/** `gpt-<major>[.<minor>]-<variant>`: hide versions older than 6.2. Unrecognised ids stay visible. */
function isSupportedCodexModel(modelId: string): boolean {
  const match = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/u.exec(modelId);
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  const [minMajor, minMinor] = MIN_CODEX_MODEL_VERSION;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

function mergeConfigHeaders(
  previous: Record<string, string> | undefined,
  headers: Record<string, string | null>,
): Record<string, string> {
  const result = { ...(previous ?? {}) };
  for (const [name, value] of Object.entries(headers)) {
    for (const existing of Object.keys(result)) {
      if (existing.toLowerCase() === name.toLowerCase()) delete result[existing];
    }
    if (value !== null) result[name] = value;
  }
  return result;
}

function validateModelAuth(auth: unknown, provider: CodexProviderAdapter): string {
  const providerName = provider.displayName;
  if (!isRecord(auth)) throw new Error(`${providerName} OAuth returned invalid request auth.`);
  if (auth.baseUrl !== undefined) {
    if (typeof auth.baseUrl !== "string") {
      throw new Error(`${providerName} OAuth returned an invalid endpoint.`);
    }
    assertCodexEndpoint(auth.baseUrl);
  }
  if (auth.headers !== undefined) {
    if (!isRecord(auth.headers)) {
      throw new Error(`${providerName} OAuth returned invalid headers.`);
    }
    for (const [name, value] of Object.entries(auth.headers)) {
      if (!name || /[\r\n]/.test(name) || (value !== null && (typeof value !== "string" || /[\r\n]/.test(value)))) {
        throw new Error(`${providerName} OAuth returned invalid headers.`);
      }
    }
  }
  if (typeof auth.apiKey !== "string" || !auth.apiKey) {
    throw new Error(`${providerName} OAuth returned no API key.`);
  }
  return auth.apiKey;
}

function readAvailableModelIds(credential: OAuthCredential): string[] | undefined {
  if (!Object.hasOwn(credential, "availableModelIds")) return undefined;
  const value = (credential as Record<string, unknown>).availableModelIds;
  if (
    !Array.isArray(value) ||
    value.length > 1_000 ||
    !value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 256)
  ) {
    throw new Error("OAuth credential has invalid availableModelIds metadata.");
  }
  return [...new Set(value)];
}

function safelyReadAvailableModelIds(credential: OAuthCredential): string[] | undefined {
  try {
    return readAvailableModelIds(credential);
  } catch {
    return undefined;
  }
}

function shallowConfigEqual(
  left: RuntimeProviderConfig | undefined,
  right: RuntimeProviderConfig | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (
      !Object.is((left as unknown as Record<string, unknown>)[key], (right as unknown as Record<string, unknown>)[key])
    )
      return false;
  }
  return true;
}

function enqueueMutation<T>(state: RuntimeOverrideState, mutate: () => Promise<T>): Promise<T> {
  const operation = state.operationTail.then(mutate);
  state.operationTail = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

function getRuntimeAuthStorage(ctx: ExtensionContext): RuntimeAuthStorage | undefined {
  // Pi 1.10 exposes runtime key mutation only on the registry's backing runtime.
  const { runtime } = ctx.modelRegistry as unknown as { runtime?: unknown };
  if (isRecord(runtime) && typeof runtime.setRuntimeApiKey === "function" && typeof runtime.removeRuntimeApiKey === "function") {
    return runtime as RuntimeAuthStorage;
  }
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}
