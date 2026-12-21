import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { prepareAccountRequest, waitForActivation } from "./sessions/activation.ts";
import { AccountStore, getOwnCredential } from "./accounts/store.ts";
import { abortError, isAbortError } from "./shared/async.ts";
import { verifyCodexResetAuth } from "./quota/reset.ts";
import {
  assertSameAccount,
  buildCodexRequestAuth,
  quotaKey,
  type CodexRequestAuth,
  DEFAULT_USAGE_TIMEOUT_MS,
  hasOfficialCodexOrigin,
  errorMessage,
  quotaFromCodexResponse,
} from "./quota/client.ts";
import { createFooter, setStatus } from "./ui/footer.ts";
import { lastObservation, mergeWindows } from "./quota/windows.ts";
import { loginAccount, removeAccount } from "./accounts/manage.ts";
import {
  activeAccountName, hasEnvironmentSelection, readEnvironmentAccount,
  type PersistSelection, type SessionSelectionOwner, type SyncCodex,
} from "./sessions/owner.ts";
import { CodexUsageController } from "./quota/refresh.ts";
import { CODEX_PROVIDER_ID, type CodexProviderAdapter, createCodexProviderAdapter } from "./accounts/oauth.ts";
import { type EnsureActiveProviderAuthResult, RuntimeAuthCoordinator } from "./accounts/auth.ts";
import {
  ACCOUNT_SELECTION_ENTRY_TYPE,
  createAccountSelectionEntryData,
  hasConversationHistory,
  hasForeignAccountSelection,
  reserveInitialAccount,
  restoreAccountSelection,
} from "./sessions/binding.ts";
import { SessionOccupancy } from "./sessions/occupancy.ts";
import { selectedModel, startupModel, tryAutoBindDefaultCodexModel } from "./sessions/model.ts";
import { panelRefresh } from "./ui/panel-refresh.ts";
import { assertCodexOrigins, resolveRuntimeModelAccess } from "./accounts/verification.ts";
import { LONG_RUN_REFRESH_MS, UsageCacheStore } from "./quota/store.ts";

const UNBOUND = "Select a Codex account with /codex.";

type CodexExtensionDependencies = {
  store?: AccountStore;
  cacheStore?: UsageCacheStore;
  provider?: CodexProviderAdapter;
  agentDir?: string;
  now?: () => number;
  random?: () => number;
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchFn?: typeof fetch;
  oauthRefreshTimeoutMs?: number;
  usageTimeoutMs?: number;
  bindRetryDelaysMs?: readonly number[];
};

export default function piCodexExtension(pi: ExtensionAPI, dependencies: CodexExtensionDependencies = {}): void {
  const store = dependencies.store ?? new AccountStore();
  const cacheStore = dependencies.cacheStore ?? new UsageCacheStore();
  const now = dependencies.now ?? (() => Date.now());
  const usageTimeoutMs = dependencies.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
  const usageController = new CodexUsageController(cacheStore, {
    now, random: dependencies.random, delay: dependencies.delay, fetchFn: dependencies.fetchFn, timeoutMs: usageTimeoutMs,
  });
  const adapter = dependencies.provider ?? createCodexProviderAdapter();

  const sessionOwners = new WeakMap<ExtensionContext["sessionManager"], SessionSelectionOwner>();
  const stoppedSessions = new WeakSet<ExtensionContext["sessionManager"]>();

  const isOwnerCurrent = (owner: SessionSelectionOwner): boolean =>
    sessionOwners.get(owner.sessionManager) === owner && !owner.signal.aborted;

  const { renderStatusFromCache, stopStatusUpdates } = createFooter(cacheStore, now, isOwnerCurrent);

  const cancelPassiveRefresh = (owner: SessionSelectionOwner | undefined): void => {
    if (!owner?.passiveController) return;
    owner.passiveController.abort(new DOMException("Passive usage refresh cancelled", "AbortError"));
    owner.passiveController = undefined;
  };

  const reserveAutomaticSeat = (owner: SessionSelectionOwner, key: string): boolean => {
    if (owner.occupancy.set(key, true)) return true;
    owner.error = "Account in use or occupancy unavailable. Choose manually with /codex.";
    return false;
  };

  const initializeOwner = async (owner: SessionSelectionOwner, allowInitial: boolean): Promise<void> => {
    if (hasEnvironmentSelection(owner)) return;
    const canAutoBind = (list: ReturnType<typeof owner.sessionManager.getEntries>): boolean => {
      const header = owner.sessionManager.getHeader();
      return header !== null &&
        header.parentSession === undefined &&
        !hasConversationHistory(list) &&
        !hasForeignAccountSelection(list, owner.sessionId) &&
        restoreAccountSelection(list, owner.sessionId).status === "missing";
    };
    try {
      const entries = owner.sessionManager.getEntries();
      const saved = restoreAccountSelection(entries, owner.sessionId);
      if (saved.status === "invalid") {
        owner.error = saved.message;
        return;
      }
      if (saved.status === "loaded") {
        if (saved.account === null) return;
        const { accounts } = await store.readAsync(owner.signal);
        if (!isOwnerCurrent(owner) || owner.sessionManager.getSessionId() !== owner.sessionId) return;
        const login = getOwnCredential(accounts, saved.account);
        if (!login || saved.key !== quotaKey(login)) {
          owner.error = "Saved login changed or unavailable. Select it again with /codex.";
          return;
        }
        if (!reserveAutomaticSeat(owner, saved.key)) return;
        owner.expectedKey = saved.key;
        owner.selectedAccount = saved.account;
      } else {
        if (!allowInitial || !canAutoBind(entries)) return;
        const cache = await cacheStore.readAsync(owner.signal).catch(() => undefined);
        if (!cache || !isOwnerCurrent(owner)) return;
        const { accounts } = await store.readAsync(owner.signal);
        if (!isOwnerCurrent(owner) || owner.sessionManager.getSessionId() !== owner.sessionId) return;
        // History, parent metadata, or an explicit selection may have arrived while waiting for the local stores.
        const current = owner.sessionManager.getEntries();
        if (!canAutoBind(current)) return;
        const choice = reserveInitialAccount(accounts, cache, owner.occupancy, startupModel(pi, owner.context), now());
        if (!choice) return;
        pi.appendEntry(ACCOUNT_SELECTION_ENTRY_TYPE, createAccountSelectionEntryData(owner.sessionId, choice.account, choice.key));
        owner.expectedKey = choice.key;
        owner.selectedAccount = choice.account;
      }
      owner.requireFreeSeat = true;
    } catch {
      owner.occupancy.set();
      owner.error = "Could not load or save the Codex selection. Choose an account with /codex.";
    }
  };

  const stopOwner = (ctx: ExtensionContext, owner: SessionSelectionOwner) => {
    cancelPassiveRefresh(owner);
    owner.controller.abort();
    owner.appliedIdentity = undefined;
    owner.syncTask = owner.pendingSyncTask = owner.startupTask = undefined;
    owner.coordinator.invalidate(ctx);
  };

  const startSessionOwner = (ctx: ExtensionContext, allowInitial = false): SessionSelectionOwner => {
    const previous = sessionOwners.get(ctx.sessionManager);
    if (previous) stopOwner(ctx, previous);
    const controller = new AbortController();
    const environment = readEnvironmentAccount();
    const owner: SessionSelectionOwner = {
      context: ctx,
      sessionManager: ctx.sessionManager,
      occupancy: new SessionOccupancy(dependencies.agentDir),
      sessionId: ctx.sessionManager.getSessionId(),
      selectedAccount: null,
      selectionRevision: 0,
      environmentAccount: environment.account,
      environmentError: environment.error,
      controller,
      signal: controller.signal,
      ready: Promise.resolve(),
      coordinator: new RuntimeAuthCoordinator(adapter),
      pendingInvalidation: false,
      preparingRun: false,
      abortTurn: false,
      startupCompleted: false,
      autoBindingModel: false,
      statusSeq: 0,
    };
    sessionOwners.set(ctx.sessionManager, owner);
    owner.signal.addEventListener("abort", () => {
      stopStatusUpdates(owner);
      owner.occupancy.set();
    }, { once: true });
    if (owner.environmentError) ctx.ui.notify(owner.environmentError, "error");
    owner.ready = initializeOwner(owner, allowInitial);
    return owner;
  };

  const ensureSessionOwner = async (
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<SessionSelectionOwner | undefined> => {
    const manager = ctx.sessionManager;
    if (stoppedSessions.has(manager)) return;
    let owner = sessionOwners.get(manager);
    if (!owner || owner.sessionId !== manager.getSessionId()) {
      owner = startSessionOwner(ctx);
    }
    const waitSignal = signal ? AbortSignal.any([owner.signal, signal]) : owner.signal;
    await waitForActivation(owner.ready, waitSignal);
    return owner;
  };

  const persistSelection: PersistSelection = (owner, accountName, key) => {
    if (!isOwnerCurrent(owner) || hasEnvironmentSelection(owner)) return false;
    if (accountName && !owner.context.isIdle()) throw new Error("Wait for the current run to finish before switching.");
    pi.appendEntry(ACCOUNT_SELECTION_ENTRY_TYPE, createAccountSelectionEntryData(owner.sessionId, accountName, key));
    if (!isOwnerCurrent(owner)) return false;
    owner.selectedAccount = accountName;
    owner.expectedKey = key;
    owner.requireFreeSeat = false;
    owner.usageKey = undefined;
    owner.selectionRevision += 1;
    owner.error = undefined;
    if (owner.usageRun) owner.usageRun.nextCheckAt = Infinity;
    cancelPassiveRefresh(owner);
    return true;
  };

  const staleResult = (): EnsureActiveProviderAuthResult => ({ status: "inactive" });

  const syncCodex: SyncCodex = (ctx, owner, model = ctx.model, beforeRequest = false) => {
    let task!: Promise<EnsureActiveProviderAuthResult>;
    task = (async () => {
      if (!isOwnerCurrent(owner)) return staleResult();
      const { signal } = owner;
      const superseded = () => {
        if (beforeRequest && signal.aborted) return staleResult();
        if (owner.syncTask && owner.syncTask !== task) return owner.syncTask;
        if (!isOwnerCurrent(owner)) return staleResult();
      };
      // A failed activation releases its seat. Reacquire before any automatic retry;
      // set() is a local no-op while this instance still holds the same seat.
      if (owner.requireFreeSeat && owner.expectedKey && !owner.error) {
        reserveAutomaticSeat(owner, owner.expectedKey);
      }
      const selectionError =
        owner.environmentError ?? (owner.environmentAccount === undefined ? owner.error : undefined);
      const selected = activeAccountName(owner);
      let result = selectionError || !selected
        ? await owner.coordinator.forceFailClosed(ctx, selected ?? "unbound", new Error(selectionError ?? UNBOUND))
        : await owner.coordinator.ensureActive(
            ctx,
            store,
            selected,
            now(),
            signal,
            { refreshTimeoutMs: dependencies.oauthRefreshTimeoutMs, expectedKey: owner.expectedKey },
          );
      let identity: string | undefined;
      let newer = superseded();
      if (newer) return newer;
      try {
        identity = owner.coordinator.getAppliedAuthIdentity(ctx, result);
        const previousIdentity = owner.appliedIdentity;
        const shouldInvalidate = previousIdentity !== identity;
        if (shouldInvalidate) owner.pendingInvalidation = true;
        if (
          owner.pendingInvalidation &&
          ctx.model?.provider === CODEX_PROVIDER_ID &&
          (beforeRequest || ctx.isIdle())
        ) {
          await adapter.invalidateConnections?.(owner.sessionId);
          newer = superseded();
          if (newer) return newer;
          owner.pendingInvalidation = false;
        } else if (
          shouldInvalidate &&
          previousIdentity !== undefined &&
          ctx.model?.provider === CODEX_PROVIDER_ID &&
          !owner.preparingRun &&
          !ctx.signal?.aborted
        ) {
          ctx.abort();
        }
        owner.appliedIdentity = identity;
      } catch (error) {
        newer = superseded();
        if (newer) return newer;
        const credential = await selectedCredential(store, result, signal);
        newer = superseded();
        if (newer) return newer;
        result = await owner.coordinator.forceFailClosed(
          ctx,
          result.status === "inactive" ? "unknown" : result.accountName,
          error,
          credential,
        );
      }
      newer = superseded();
      if (newer) return newer;
      owner.coordinator.commitActiveCredential(ctx, result, identity ?? "");
      owner.usageKey = owner.coordinator.getActiveVerifiedCredential(ctx)?.key;
      owner.expectedKey ??= owner.usageKey;
      if (!owner.occupancy.set(owner.usageKey) && owner.usageKey) {
        ctx.ui.notify("Could not record this session's Codex occupancy.", "warning");
      }
      owner.result = result;
      // Startup already paints before auth and once the effective model is known.
      if (!owner.startupTask) void renderStatusFromCache(ctx, owner, model);
      return result;
    })();
    owner.syncTask = task;
    owner.pendingSyncTask = task;
    const clearPending = () => {
      if (!isOwnerCurrent(owner) || owner.pendingSyncTask !== task) return;
      owner.pendingSyncTask = undefined;
    };
    void task.then(clearPending, clearPending);
    return task;
  };

  const startupCodex = (ctx: ExtensionContext, owner: SessionSelectionOwner): Promise<EnsureActiveProviderAuthResult> => {
    if (owner.startupCompleted) {
      return Promise.resolve(owner.result ?? staleResult());
    }
    if (owner.startupTask) return owner.startupTask;
    let task!: Promise<EnsureActiveProviderAuthResult>;
    task = syncCodex(ctx, owner).finally(() => {
      if (!isOwnerCurrent(owner) || owner.startupTask !== task) return;
      owner.startupTask = undefined;
      owner.startupCompleted = true;
    });
    owner.startupTask = task;
    return task;
  };

  const bindModel = async (ctx: ExtensionContext, owner: SessionSelectionOwner) => {
    if (owner.result?.status !== "active") return;
    const model = selectedModel(ctx);
    if (model) {
      if (model.provider !== CODEX_PROVIDER_ID || !owner.coordinator.isModelAvailable(model.id)) {
        ctx.ui.notify("Choose an available OpenAI Codex model with /model.", "warning");
      }
      return;
    }
    const revision = owner.selectionRevision;
    const current = () => isOwnerCurrent(owner) && owner.selectionRevision === revision && owner.result?.status === "active";
    const bind = await tryAutoBindDefaultCodexModel({
      pi, ctx, isModelAvailable: (id) => owner.coordinator.isModelAvailable(id), isOwnerCurrent: current,
      setAutoBinding: (active) => { owner.autoBindingModel = active; },
      isAutoBinding: () => owner.autoBindingModel, signal: owner.signal,
      retryDelaysMs: dependencies.bindRetryDelaysMs,
    });
    if (bind.status === "failed" && current()) {
      ctx.ui.notify(`Could not auto-select the default Codex model: ${bind.reason}. Pick one with /model.`, "warning");
    } else if (bind.status === "skipped" && current() && !selectedModel(ctx) && !owner.autoBindingModel) {
      ctx.ui.notify("Choose an OpenAI Codex model with /model.", "info");
    }
    return bind.status === "bound" ? bind.model : selectedModel(ctx);
  };

  const syncStartup = async (ctx: ExtensionContext, owner: SessionSelectionOwner): Promise<void> => {
    try {
      // Keep setModel outside owner.ready: model_select waits on it.
      await owner.ready;
      if (!isOwnerCurrent(owner)) return;
      // Show the stored identity's snapshot while authentication is pending. Never look up an alias alone.
      if (!owner.result) owner.usageKey = owner.expectedKey;
      await renderStatusFromCache(ctx, owner, ctx.model);
      if (!isOwnerCurrent(owner)) return;
      const result = await startupCodex(ctx, owner);
      if (!isOwnerCurrent(owner)) return;

      if (!activeAccountName(owner) && !hasEnvironmentSelection(owner)) {
        ctx.ui.notify(owner.error ?? UNBOUND, "warning");
      } else if (result.status === "error" && (!hasEnvironmentSelection(owner) || ctx.model?.provider === CODEX_PROVIDER_ID)) {
        ctx.ui.notify(
          hasEnvironmentSelection(owner)
            ? `${adapter.displayName} account selected by PI_ACCOUNT failed closed. Check that the account exists and its authentication is valid.`
            : `${adapter.displayName} account "${result.accountName}" failed closed: ${result.message}`,
          "error",
        );
      }

      const effectiveModel = await bindModel(ctx, owner);

      if (isOwnerCurrent(owner)) await renderStatusFromCache(ctx, owner, effectiveModel);
    } catch (error) {
      if (!isOwnerCurrent(owner)) return;
      try {
        ctx.ui.notify(`Codex startup activation failed: ${errorMessage(error)}`, "error");
      } catch {
        // Detached startup must stay handled if the UI disappears during replacement or reload.
      }
    }
  };

  const readLogin = async (name: string, signal: AbortSignal) =>
    getOwnCredential((await store.readAsync(signal)).accounts, name);

  const resolveActiveUsageAuth = async (
    ctx: ExtensionContext, owner: SessionSelectionOwner, key: string, purpose: "usage" | "reset" = "usage",
  ): Promise<CodexRequestAuth> => {
    assertCodexOrigins(ctx);
    const verified = owner.coordinator.getActiveVerifiedCredential(ctx);
    if (!verified || key !== owner.usageKey || key !== verified.key) throw new Error("Codex account is no longer active.");
    const runtimeAccess = purpose === "reset" && ctx.model?.provider === CODEX_PROVIDER_ID
      ? await resolveRuntimeModelAccess(ctx, ctx.model) : undefined;
    const stored = await readLogin(verified.accountName, owner.signal);
    assertSameAccount(stored, key);
    if (!isOwnerCurrent(owner) || key !== owner.usageKey || verified.accountName !== activeAccountName(owner) ||
        stored.access !== verified.access || stored.expires <= now()) {
      throw new Error("Codex login changed or expired. Refresh again.");
    }
    assertCodexOrigins(ctx);
    return purpose === "reset" ? verifyCodexResetAuth(runtimeAccess ?? "", stored) : usageAuth(stored);
  };

  pi.registerCommand("codex", {
    description: "Codex accounts and remaining quota",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (!ctx.hasUI) return ctx.ui.notify("/codex requires interactive UI (TUI or RPC mode).", "error");
      if (args.trim()) return ctx.ui.notify("Use /codex without arguments.", "warning");
      const owner = await ensureSessionOwner(ctx);
      if (!owner || !isOwnerCurrent(owner)) return;
      const { signal } = owner;
      const isCurrent = () => isOwnerCurrent(owner);
      const { pickCodexAction, panelAccounts } = await import("./ui/panel.ts");
      const syncAuth = async (request: AbortSignal) => {
        request.throwIfAborted();
        // Cancelling a panel operation must not cancel shared session authentication.
        const result = await waitForActivation(syncCodex(ctx, owner), request);
        if (!isCurrent() || request.aborted || !result) throw abortError();
        if (result.status === "error") throw new Error(`Codex authentication failed: ${result.message}`);
      };
      let selected: string | undefined;
      let notice: string | undefined;
      while (isCurrent()) {
        const data = await store.readAsync(signal).catch((error) => {
          if (isCurrent()) ctx.ui.notify(`Cannot load Codex accounts: ${errorMessage(error)}`, "error");
          return undefined;
        });
        if (!data || !isCurrent()) return;
        const names = Object.keys(data.accounts);
        const expired = new Set(names.filter((name) => data.accounts[name].expires <= now()));
        const selectedName = activeAccountName(owner);
        const login = selectedName && getOwnCredential(data.accounts, selectedName);
        const active = !owner.error && login && (!owner.expectedKey || quotaKey(login) === owner.expectedKey) ? selectedName : undefined;
        const accounts = panelAccounts(names, active, owner.occupancy.counts(), expired, (name) => quotaKey(data.accounts[name]));
        const runRefresh = panelRefresh(accounts, usageController, now, async (row, request) => {
          const stored = await readLogin(row.name, request);
          assertSameAccount(stored, row.key);
          if (row.active) {
            if (row.name !== activeAccountName(owner)) throw abortError();
            await syncAuth(request);
            return resolveActiveUsageAuth(ctx, owner, row.key);
          }
          row.expired = stored.expires <= now();
          if (row.expired) throw new Error("Token expired — switch to this account to refresh.");
          return usageAuth(stored);
        });
        const refresh: typeof runRefresh = async (...params) => {
          if (!owner.usageKey || !usageController.hasInFlight(owner.usageKey)) cancelPassiveRefresh(owner);
          try { return await runRefresh(...params); }
          finally { if (isCurrent()) void renderStatusFromCache(ctx, owner); }
        };
        const choice = await pickCodexAction(ctx, {
          accounts, occupancy: owner.occupancy,
          pinned: hasEnvironmentSelection(owner), canReset: ctx.model?.provider === CODEX_PROVIDER_ID,
          notice: notice || owner.environmentError || owner.error || (selectedName && owner.result?.status === "error" ? "Authentication failed · fail-closed" : undefined),
          selected, signal, cacheStore, now, refresh,
        }).catch((error) => {
          if (isCurrent()) ctx.ui.notify(`Cannot open Codex panel: ${errorMessage(error)}`, "error");
          return undefined;
        });
        if (!choice || !isCurrent()) return;
        const { action, name } = choice;
        const key = accounts.find((row) => row.name === name)?.key ?? "";
        if (!key && action !== "add" && action !== "all") return;
        selected = name;
        notice = undefined;
        try {
          if (action === "switch" || action === "add" || action === "remove") {
            await ctx.waitForIdle();
            if (!isCurrent()) return;
          }
          if (action === "switch") {
            if (hasEnvironmentSelection(owner)) throw new Error("PI_ACCOUNT controls this session.");
            assertSameAccount(await readLogin(name, signal), key);
            if (!persistSelection(owner, name, key)) return;
            await syncAuth(signal);
            if (owner.usageKey !== key) throw new Error("Account changed while switching. Check the active login.");
            await bindModel(ctx, owner);
            return;
          } else if (action === "add") {
            const input = await ctx.ui.input("Name this Codex account:", "work", { signal });
            if (input !== undefined && isCurrent()) {
              const activated = await loginAccount(ctx, store, adapter, input, syncCodex, persistSelection, owner, isCurrent);
              if (activated && isCurrent()) await bindModel(ctx, owner);
              selected = undefined;
            }
          } else if (action === "remove") {
            if (await ctx.ui.confirm("Remove account", `Remove Codex account "${name}"?`, { signal }) && isCurrent()) {
              await removeAccount(ctx, store, name, key, syncCodex, persistSelection, owner, isCurrent);
            }
          } else if (action === "reset" && name === activeAccountName(owner)) {
            const { redeemReset } = await import("./ui/reset-action.ts");
            await redeemReset(ctx, usageController, {
              account: name, key, signal, isCurrent: () => isCurrent() && name === activeAccountName(owner), syncAuth,
              resetAuth: () => resolveActiveUsageAuth(ctx, owner, key, "reset"), usageAuth: () => resolveActiveUsageAuth(ctx, owner, key),
              now, timeoutMs: usageTimeoutMs, fetchFn: dependencies.fetchFn,
            });
            await renderStatusFromCache(ctx, owner);
          } else if (action === "refresh" || action === "all") {
            notice = await refresh(action === "all" ? undefined : name, signal, () => {});
          }
        } catch (error) {
          if (!isCurrent() || isAbortError(error)) return;
          notice = (owner.result?.status === "error" ? "Fail-closed · " : "") + errorMessage(error);
        }
      }
    },
  });

  pi.on("session_start", (event, ctx) => {
    stoppedSessions.delete(ctx.sessionManager);
    const owner = startSessionOwner(ctx, event.reason === "startup" || event.reason === "new");
    if (ctx.mode !== "tui") {
      return waitForActivation(syncStartup(ctx, owner), owner.signal);
    }
    void syncStartup(ctx, owner);
  });

  pi.on("session_before_tree", async (event, ctx) => {
    if (!event.preparation.userWantsSummary || !event.preparation.entriesToSummarize.length) return;
    if (ctx.model?.provider !== CODEX_PROVIDER_ID || event.signal.aborted) return;
    const owner = await ensureSessionOwner(ctx, event.signal);
    if (!owner || !isOwnerCurrent(owner) || event.signal.aborted) return;
    let selectionError =
      owner.environmentError ?? (owner.environmentAccount === undefined ? owner.error : undefined);
    let active = activeAccountName(owner);
    const pending =
      owner.pendingSyncTask ??
      owner.startupTask ??
      (!selectionError && active && !owner.startupCompleted ? startupCodex(ctx, owner) : undefined);
    if (pending) {
      await waitForActivation(pending, event.signal);
      if (!isOwnerCurrent(owner) || event.signal.aborted || ctx.model?.provider !== CODEX_PROVIDER_ID) return;
      selectionError =
        owner.environmentError ?? (owner.environmentAccount === undefined ? owner.error : undefined);
      active = activeAccountName(owner);
    }
    const verified = owner.coordinator.getActiveVerifiedCredential(ctx);
    if (
      !selectionError &&
      active &&
      owner.result?.status === "active" &&
      verified?.accountName === active &&
      verified.key === owner.usageKey
    ) {
      return;
    }
    const message = selectionError
      ? `Cannot summarize branch: ${selectionError}`
      : !active
        ? `Cannot summarize branch: ${UNBOUND}`
        : owner.result?.status === "error"
          ? hasEnvironmentSelection(owner)
            ? "Cannot summarize branch: Codex account selected by PI_ACCOUNT failed closed. Check /codex."
            : `Cannot summarize branch: Codex account "${owner.result.accountName}" failed closed. Check /codex.`
          : "Cannot summarize branch: Codex account is not active yet. Check /codex.";
    ctx.ui.notify(message, "warning");
    return { cancel: true };
  });

  pi.on("model_select", async (event, ctx) => {
    const existing = sessionOwners.get(ctx.sessionManager);
    cancelPassiveRefresh(existing);
    if (existing?.usageRun) existing.usageRun.nextCheckAt = Infinity;
    const owner = await ensureSessionOwner(ctx);
    if (!owner || !isOwnerCurrent(owner)) return;

    if (event.model.provider === CODEX_PROVIDER_ID) {
      // Re-entrancy guard: startup auto-bind just synced auth before calling pi.setModel().
      if (owner.autoBindingModel) {
        await renderStatusFromCache(ctx, owner, event.model);
        return;
      }
      const result = await syncCodex(ctx, owner, event.model);
      if (
        isOwnerCurrent(owner) &&
        ctx.model?.provider === CODEX_PROVIDER_ID &&
        owner.pendingInvalidation &&
        !owner.preparingRun &&
        !ctx.isIdle() &&
        !ctx.signal?.aborted
      ) {
        ctx.abort();
      }
      if (isOwnerCurrent(owner) && result.status === "error" && hasEnvironmentSelection(owner)) {
        ctx.ui.notify(
          `${adapter.displayName} account selected by PI_ACCOUNT failed closed. Check that the account exists and its authentication is valid.`,
          "error",
        );
      }
    } else {
      await renderStatusFromCache(ctx, owner, event.model);
      ctx.ui.notify("Only OpenAI Codex models are supported. Choose one with /model.", "warning");
    }
  });

  pi.on("input", (_event, ctx) => {
    cancelPassiveRefresh(sessionOwners.get(ctx.sessionManager));
  });

  pi.on("before_agent_start", async (event, ctx) => {
    cancelPassiveRefresh(sessionOwners.get(ctx.sessionManager));
    const owner = await ensureSessionOwner(ctx);
    if (!owner || !isOwnerCurrent(owner)) {
      ctx.abort();
      return;
    }
    owner.abortTurn = false;
    owner.usageRun = undefined;
    if (ctx.model?.provider !== CODEX_PROVIDER_ID) return;
    owner.preparingRun = true;
    try {
      const requestSignal = ctx.signal;
      if (requestSignal?.aborted) return;
      const syncTask = owner.startupCompleted
        ? syncCodex(ctx, owner, ctx.model, true)
        : startupCodex(ctx, owner);
      const result = requestSignal ? await waitForActivation(syncTask, requestSignal) : await syncTask;
      if (!isOwnerCurrent(owner) || requestSignal?.aborted || !result) return;
      if (result.status === "error") owner.abortTurn = true;
      if (result.status === "active" && ctx.model && !owner.coordinator.isModelAvailable(ctx.model.id)) {
        owner.abortTurn = true;
        ctx.ui.notify(
          hasEnvironmentSelection(owner)
            ? `${adapter.displayName} model ${ctx.model.id} is not available to the account selected by PI_ACCOUNT.`
            : `${adapter.displayName} model ${ctx.model.id} is not available to account "${result.accountName}".`,
          "error",
        );
      }
      if (owner.usageKey && !owner.abortTurn && ctx.model?.provider === CODEX_PROVIDER_ID) {
        const interactive = ctx.hasUI && event.messageType !== "custom";
        owner.usageRun = {
          accountKey: owner.usageKey,
          modelId: ctx.model.id,
          nextCheckAt: interactive ? now() + LONG_RUN_REFRESH_MS : Infinity,
        };
        if (interactive) startPassiveRefresh(ctx, owner);
      }
    } catch (error) {
      if (!ctx.signal?.aborted) {
        owner.abortTurn = true;
        throw error;
      }
    } finally {
      owner.preparingRun = false;
    }
  });

  pi.on("turn_start", async (_event, ctx) => {
    const manager = ctx.sessionManager;
    const owner = sessionOwners.get(manager);
    if (!owner || ctx.model?.provider !== CODEX_PROVIDER_ID) {
      ctx.abort();
      ctx.ui.notify("This session requires a /codex account and an OpenAI Codex model (/model).", "error");
      return;
    }
    try {
      if (owner.pendingSyncTask) {
        const result = await waitForActivation(owner.pendingSyncTask, ctx.signal ?? owner.signal);
        if (!result || !isOwnerCurrent(owner)) return;
        if (result.status === "error") owner.abortTurn = true;
      }
      if (!await prepareAccountRequest(ctx, owner, isOwnerCurrent, syncCodex)) return;
      if (!isOwnerCurrent(owner) || ctx.signal?.aborted) return;
      assertCodexOrigins(ctx);
      const verified = owner.coordinator.getActiveVerifiedCredential(ctx);
      if (!verified || owner.result?.status !== "active" || ctx.model?.provider !== CODEX_PROVIDER_ID ||
          !owner.coordinator.isModelAvailable(ctx.model.id) ||
          await resolveRuntimeModelAccess(ctx, ctx.model) !== verified.access) {
        throw new Error("The selected model or OAuth login changed.");
      }
    } catch {
      if (isOwnerCurrent(owner) && !ctx.signal?.aborted) {
        ctx.abort();
        ctx.ui.notify("Codex request stopped: could not verify the model endpoint or active account.", "error");
      }
      return;
    }
    const run = owner.usageRun;
    if (!run?.lastConsumption || owner.passiveController || !isOwnerCurrent(owner) || ctx.signal?.aborted) return;
    if (ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== run.modelId ||
        owner.usageKey !== run.accountKey) return;
    if (now() >= run.nextCheckAt) startPassiveRefresh(ctx, owner, true);
  });

  pi.on("turn_end", (event, ctx) => {
    const owner = sessionOwners.get(ctx.sessionManager);
    const run = owner?.usageRun;
    if (!owner || !run || !isOwnerCurrent(owner)) return;
    const { quota, pairedQuota } = run;
    run.pairedQuota = undefined;
    run.quota = undefined; // A later tool turn must not inherit this response, even on error or zero usage.
    if (!hasCodexConsumption(event.message)) return;
    if (ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== run.modelId ||
        !hasOfficialCodexOrigin(ctx.model.baseUrl) || owner.result?.status === "error" ||
        owner.usageKey !== run.accountKey) return;
    // Store operations are serialized: the next eligibility read follows this write without blocking Pi.
    run.lastConsumption = cacheStore.recordConsumption(run.accountKey, quota, now(), pairedQuota, owner.signal).catch(() => undefined);
  });

  function startPassiveRefresh(ctx: ExtensionContext, owner: SessionSelectionOwner, longRun = false): void {
    const expectedAccountKey = owner.usageKey;
    if (!expectedAccountKey) return;
    const passiveController = new AbortController();
    owner.passiveController = passiveController;
    const passiveSignal = AbortSignal.any([owner.signal, passiveController.signal, ...(ctx.signal ? [ctx.signal] : [])]);
    const run = owner.usageRun;

    void usageController
      .runPassiveRefresh({
        accountKey: expectedAccountKey,
        longRun,
        signal: passiveSignal,
        isStillCurrent: () =>
          isOwnerCurrent(owner) &&
          !passiveController.signal.aborted &&
          ctx.model?.provider === CODEX_PROVIDER_ID &&
          owner.usageKey === expectedAccountKey &&
          owner.result?.status !== "error",
        resolveAuth: async () => {
          try {
            return await resolveActiveUsageAuth(ctx, owner, expectedAccountKey);
          } catch {
            return undefined;
          }
        },
        // Reuse the eligibility snapshot even when cooling down or at the daily cap.
        onCacheRead: (cache) => {
          const entry = cache.accounts[expectedAccountKey];
          if (run && entry) run.nextCheckAt = Math.max(run.nextCheckAt, lastObservation(entry) + LONG_RUN_REFRESH_MS);
          void renderStatusFromCache(ctx, owner, ctx.model, cache);
        },
        onUpdated: () => void renderStatusFromCache(ctx, owner),
      })
      .then((outcome) => {
        if (run && (outcome === "updated" || outcome === "failed")) {
          run.nextCheckAt = Math.max(run.nextCheckAt, now() + LONG_RUN_REFRESH_MS);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (owner.passiveController === passiveController) {
          owner.passiveController = undefined;
        }
      });
  }

  const observeQuota = (ctx: ExtensionContext, source: Parameters<typeof quotaFromCodexResponse>[0]) => {
    const owner = sessionOwners.get(ctx.sessionManager);
    const run = owner?.usageRun;
    if (!owner || !run || !isOwnerCurrent(owner) || owner.usageKey !== run.accountKey) return;
    if (ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== run.modelId) return;
    if (!hasOfficialCodexOrigin(ctx.model.baseUrl)) return;
    const capturedAt = now();
    const windows = quotaFromCodexResponse(source, capturedAt);
    if (!windows) return;
    if (windows.length === 2) run.pairedQuota = windows;
    run.quota = mergeWindows(run.quota, windows);
    run.nextCheckAt = Math.max(run.nextCheckAt, capturedAt + LONG_RUN_REFRESH_MS);
    void renderStatusFromCache(ctx, owner);
    // A normal model response supplied the footer data before the delayed GET was needed.
    if (!usageController.hasInFlight(run.accountKey)) cancelPassiveRefresh(owner);
  };

  pi.on("after_provider_response", (event, ctx) => {
    if (event.status >= 400) {
      cancelPassiveRefresh(sessionOwners.get(ctx.sessionManager));
      if (ctx.model?.provider === CODEX_PROVIDER_ID && (event.status === 403 || event.status === 429)) {
        ctx.abort();
        ctx.ui.notify(`Codex HTTP ${event.status}: run stopped. Account unchanged.`, "warning");
      }
    } else if (event.status === 200 && event.headers["x-codex-primary-used-percent"] !== undefined) {
      observeQuota(ctx, { headers: event.headers });
    }
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if ((event.data as { type?: string } | null)?.type !== "codex.rate_limits") return;
    if (event.provider !== CODEX_PROVIDER_ID || event.model !== ctx.model?.id) return;
    observeQuota(ctx, { event: event.data });
  });

  pi.on("agent_end", async (event, ctx) => {
    const owner = sessionOwners.get(ctx.sessionManager);
    if (!owner || !isOwnerCurrent(owner)) return;
    cancelPassiveRefresh(owner);
    const run = owner.usageRun;
    owner.usageRun = undefined;
    if (ctx.model?.provider !== CODEX_PROVIDER_ID || owner.result?.status === "error") return;
    if (!hasOfficialCodexOrigin(ctx.model.baseUrl)) return;
    const accountKey = owner.usageKey;
    if (!accountKey || (run && run.accountKey !== accountKey)) return;
    // Fallback for runs without a turn boundary. Never replay usage already covered by a mid-run GET.
    if (run?.lastConsumption) await run.lastConsumption;
    else if (event.messages?.some(hasCodexConsumption)) {
      await cacheStore.recordConsumption(accountKey, run?.quota, now(), run?.pairedQuota, owner.signal).catch(() => undefined);
    }
    if (isOwnerCurrent(owner) && owner.usageKey === accountKey) {
      await renderStatusFromCache(ctx, owner);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const manager = ctx.sessionManager;
    const owner = sessionOwners.get(manager);
    stoppedSessions.add(manager);
    if (!owner) {
      setStatus(ctx, undefined);
      return;
    }
    sessionOwners.delete(manager);
    stopOwner(ctx, owner);
    await owner.coordinator.clear(ctx).catch(() => undefined);
    if (stoppedSessions.has(manager)) setStatus(ctx, undefined);
  });
}

function usageAuth(stored: OAuthCredential): CodexRequestAuth {
  return buildCodexRequestAuth(stored.access, stored.accountId, [stored.refresh]);
}

function hasCodexConsumption(message: TurnEndEvent["message"]): boolean {
  if (message.role !== "assistant" || message.provider !== CODEX_PROVIDER_ID ||
      message.stopReason === "error" || message.stopReason === "aborted" || !message.usage) return false;
  const { totalTokens, input, output, cacheRead, cacheWrite } = message.usage;
  return [totalTokens, input, output, cacheRead, cacheWrite].some((n) => Number.isFinite(n) && n > 0);
}

async function selectedCredential(
  store: AccountStore,
  result: EnsureActiveProviderAuthResult,
  signal?: AbortSignal,
): Promise<OAuthCredential | undefined> {
  if (result.status === "inactive") return undefined;
  try {
    const state = await store.readAsync(signal);
    return getOwnCredential(state.accounts, result.accountName);
  } catch {
    return undefined;
  }
}
