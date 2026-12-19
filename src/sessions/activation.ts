import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionSelectionOwner, SyncCodex } from "./owner.ts";
import { CODEX_PROVIDER_ID } from "../accounts/oauth.ts";
import { raceWithSignal } from "../shared/async.ts";

// A replacement sync belongs to the session, not the requesting consumer. Stop waiting on
// cancellation without aborting that shared work, and release the listener on settlement.
export async function waitForActivation<T>(task: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  try {
    return await raceWithSignal(task, signal);
  } catch (error) {
    if (signal.aborted) return undefined;
    throw error;
  }
}

export async function prepareAccountRequest(
  ctx: ExtensionContext,
  owner: SessionSelectionOwner,
  isOwnerCurrent: (owner: SessionSelectionOwner) => boolean,
  syncCodex: SyncCodex,
): Promise<boolean> {
  if (!isOwnerCurrent(owner)) return false;
  const signal = ctx.signal ?? owner.signal;
  // Pi awaits turn_start before preparing a request, although ctx.isIdle() is false.
  while (isOwnerCurrent(owner) && !signal.aborted) {
    if (ctx.model?.provider !== CODEX_PROVIDER_ID) break;
    if (owner.pendingInvalidation) {
      const result = await waitForActivation(syncCodex(ctx, owner, ctx.model, true), signal);
      if (!result || !isOwnerCurrent(owner) || signal.aborted) return false;
      if (result.status === "error") owner.abortTurn = true;
      if (ctx.model?.provider !== CODEX_PROVIDER_ID) continue;
      if (result.status !== "error" && owner.pendingInvalidation) continue;
    }
    if (!owner.abortTurn) return true;
    owner.abortTurn = false;
    break;
  }
  if (!signal.aborted) ctx.abort();
  return false;
}
