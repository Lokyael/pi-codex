import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { parseAccountName } from "../accounts/store.ts";
import type { UsageModelLike } from "../quota/windows.ts";
import type { CodexUsageCacheData } from "../quota/store.ts";
import { rankAccounts } from "./allocation.ts";
import type { SessionOccupancy } from "./occupancy.ts";

export const ACCOUNT_SELECTION_ENTRY_TYPE = "pi-codex-selection";

type Selection = { account: string; key: string } | { account: null; key?: never };
type EntryData = Selection & { version: 1; sessionId: string };

type RestoredSelection =
  | { status: "missing" }
  | ({ status: "loaded" } & Selection)
  | { status: "invalid"; message: string };

export function hasConversationHistory(entries: readonly SessionEntry[]): boolean {
  return entries.some((e) => e.type === "message" || e.type === "custom_message" || e.type === "context_edit" ||
    e.type === "compaction" || e.type === "branch_summary");
}

/** Aliases compete for one seat. Only the winner may proceed to OAuth activation. */
export function reserveInitialAccount(
  accounts: Record<string, OAuthCredential>,
  cache: CodexUsageCacheData,
  occupancy: SessionOccupancy,
  model: UsageModelLike | undefined,
  now: number,
): { account: string; key: string } | undefined {
  const ranked = rankAccounts(accounts, cache, model, now);
  const key = occupancy.reserveFirstFree(ranked.map((candidate) => candidate.key));
  return ranked.find((candidate) => candidate.key === key);
}

export function restoreAccountSelection(entries: readonly SessionEntry[], sessionId: string): RestoredSelection {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== ACCOUNT_SELECTION_ENTRY_TYPE) continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || !("sessionId" in data) || data.sessionId !== sessionId) continue;
    try {
      const { version, account, key } = data as Record<string, unknown>;
      if (version === 1) return { status: "loaded", ...createAccountSelectionEntryData(sessionId, account, key) };
    } catch {
      // Never fall back to an earlier selection after an invalid entry.
    }
    return { status: "invalid", message: "Cannot verify the saved Codex login. Select it again with /codex." };
  }
  return { status: "missing" };
}

export function createAccountSelectionEntryData(sessionId: string, account: unknown, key?: unknown): EntryData {
  if (!sessionId) throw new Error("Missing Pi session ID.");
  if (account === null && key === undefined) return { version: 1, sessionId, account };
  if (typeof account !== "string" || !parseAccountName(account).ok || account.trim() !== account ||
      typeof key !== "string" || !/^id:[a-f0-9]{64}$/.test(key)) {
    throw new Error("Invalid Codex account selection.");
  }
  return { version: 1, sessionId, account, key };
}
