import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER_ID } from "../accounts/oauth.ts";
import type { CodexUsageCacheData, UsageCacheStore } from "../quota/store.ts";
import { mergeQuota } from "../quota/windows.ts";
import { hasEnvironmentSelection, type SessionSelectionOwner } from "../sessions/owner.ts";
import { statusline } from "./statusline.ts";

export const CODEX_STATUS_KEY = "pi-codex";

export function createFooter(
  cacheStore: UsageCacheStore, now: () => number, isOwnerCurrent: (owner: SessionSelectionOwner) => boolean,
) {
  const publishStatus = (
    ctx: ExtensionContext,
    owner: SessionSelectionOwner,
    seq: number,
    value: string | undefined,
  ): void => {
    if (!isOwnerCurrent(owner) || seq !== owner.statusSeq) return;
    if (value === owner.lastStatus) return; // unchanged: avoid redundant repaints
    owner.lastStatus = value;
    setStatus(ctx, value);
  };

  const stopStatusUpdates = (owner: SessionSelectionOwner): void => {
    clearTimeout(owner.statusTimer);
    owner.stopWatchingUsage?.();
    owner.stopWatchingUsage = undefined;
  };

  /** Local-only repaint. Clock changes use the snapshot; only Pi events and cache writes read disk. */
  const renderStatusFromCache = async (
    ctx: ExtensionContext,
    owner: SessionSelectionOwner,
    model = ctx.model,
    cached?: CodexUsageCacheData,
  ): Promise<void> => {
    if (!isOwnerCurrent(owner) || !ctx.hasUI) return;
    const seq = ++owner.statusSeq;
    const result = owner.result;
    const fromEnv = hasEnvironmentSelection(owner);
    if (model?.provider !== CODEX_PROVIDER_ID || (!fromEnv && !owner.selectedAccount)) {
      stopStatusUpdates(owner);
      publishStatus(ctx, owner, seq, undefined);
      return;
    }
    if (result?.status === "error") {
      stopStatusUpdates(owner);
      const label = fromEnv ? "PI_ACCOUNT" : result.accountName;
      publishStatus(ctx, owner, seq, statusline({ model, accountLabel: label, authError: true }, now()).text);
      return;
    }
    clearTimeout(owner.statusTimer);
    owner.stopWatchingUsage ??= cacheStore.watchWrites(() => {
      void renderStatusFromCache(owner.context, owner);
    });
    const accountKey = owner.usageKey;
    const accountLabel = fromEnv ? "PI_ACCOUNT" : owner.selectedAccount!;
    let cache;
    try {
      cache = cached ?? (await cacheStore.readForStatus(owner.signal));
    } catch {
      cache = undefined;
    }
    // Preview this turn without publishing it to other sessions until consumption is confirmed.
    const entry = accountKey ? cache?.accounts[accountKey] : undefined;
    const run = owner.usageRun;
    const quota = run?.quota && run.accountKey === accountKey && run.modelId === model.id
      ? mergeQuota(entry, run.quota) : entry;
    const snapshot = { model, accountLabel, quota };
    const paint = () => {
      if (!isOwnerCurrent(owner) || seq !== owner.statusSeq || owner.usageKey !== accountKey) return;
      const at = now();
      const { text, next } = statusline(snapshot, at);
      publishStatus(ctx, owner, seq, text);
      if (next !== undefined) {
        owner.statusTimer = setTimeout(paint, Math.min(2_147_483_647, Math.ceil(next - at)));
        owner.statusTimer.unref();
      }
    };
    paint();
  };

  return { renderStatusFromCache, stopStatusUpdates };
}

export function setStatus(ctx: ExtensionContext, value: string | undefined): void {
  try {
    ctx.ui.setStatus(CODEX_STATUS_KEY, value);
  } catch (error) {
    if (!isStaleContextError(error)) throw error;
  }
}

function isStaleContextError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes("This extension ctx is stale after session replacement or reload")
  );
}
