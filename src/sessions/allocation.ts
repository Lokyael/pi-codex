import type { OAuthCredential } from "@earendil-works/pi-ai";
import { codexAccountIdFromAccessToken, quotaKey } from "../quota/client.ts";
import type { CodexUsageCacheData } from "../quota/store.ts";
import { baseWindows, projectQuota, selectCodexGroup, type UsageModelLike } from "../quota/windows.ts";

type Candidate = {
  account: string;
  key: string;
  primary: number;
  weekly: number;
  estimated: boolean;
  measuredAt: number;
};

/** Offline and deterministic. Occupancy is deliberately NOT read here: it must be checked at claim time. */
export function rankAccounts(
  accounts: Record<string, OAuthCredential>, cache: CodexUsageCacheData, model: UsageModelLike | undefined, now: number,
): Candidate[] {
  if (cache.backoff && cache.backoff.until > now) return [];
  const candidates = new Map<string, Candidate>();
  // A verified identity has one seat even if it has several names. Stable ties retain name order.
  for (const account of Object.keys(accounts).sort()) {
    const login = accounts[account];
    const id = codexAccountIdFromAccessToken(login.access);
    if (!id || (login.accountId !== undefined && login.accountId !== id)) continue;
    const key = quotaKey(login);
    if (candidates.has(key)) continue;
    const windows = projectQuota(cache.accounts[key], now);
    const [primary, weekly] = baseWindows(windows);
    if (!primary?.remaining || !weekly?.remaining) continue;
    const group = selectCodexGroup(windows, model);
    const required = windows.filter((w) => w.groupId === "codex" || w.groupId === group);
    if (required.some((w) => !w.remaining)) continue;
    candidates.set(key, {
      account, key, primary: primary.remaining, weekly: weekly.remaining,
      estimated: required.some((w) => w.estimated),
      measuredAt: Math.max(...required.map((w) => w.measuredAt)),
    });
  }
  return [...candidates.values()].sort((a, b) =>
    b.primary - a.primary || b.weekly - a.weekly || Number(a.estimated) - Number(b.estimated) || b.measuredAt - a.measuredAt);
}
