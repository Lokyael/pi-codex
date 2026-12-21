import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EnsureActiveProviderAuthResult, RuntimeAuthCoordinator } from "../accounts/auth.ts";
import { parseAccountName } from "../accounts/store.ts";
import type { QuotaWindow } from "../quota/windows.ts";
import type { CodexUsageCacheData } from "../quota/store.ts";
import type { SessionOccupancy } from "./occupancy.ts";

export type SessionSelectionOwner = {
  context: ExtensionContext;
  sessionManager: ExtensionContext["sessionManager"];
  occupancy: SessionOccupancy;
  expectedKey?: string;
  requireFreeSeat?: boolean;
  sessionId: string;
  selectedAccount: string | null;
  selectionRevision: number;
  error?: string;
  environmentAccount?: string;
  environmentError?: string;
  controller: AbortController;
  signal: AbortSignal;
  ready: Promise<void>;
  coordinator: RuntimeAuthCoordinator;
  result?: EnsureActiveProviderAuthResult;
  appliedIdentity?: string;
  pendingInvalidation: boolean;
  preparingRun: boolean;
  abortTurn: boolean;
  syncTask?: Promise<EnsureActiveProviderAuthResult>;
  pendingSyncTask?: Promise<EnsureActiveProviderAuthResult>;
  startupTask?: Promise<EnsureActiveProviderAuthResult>;
  startupCompleted: boolean;
  autoBindingModel: boolean;
  passiveController?: AbortController;
  probeController?: AbortController;
  usageKey?: string;
  usageRun?: {
    accountKey: string;
    modelId: string;
    nextCheckAt: number;
    lastConsumption?: Promise<CodexUsageCacheData | undefined>;
    quota?: QuotaWindow[];
    pairedQuota?: QuotaWindow[];
  };
  statusSeq: number;
  lastStatus?: string;
  statusTimer?: ReturnType<typeof setTimeout>;
  stopWatchingUsage?: () => void;
};

export type SyncCodex = (
  ctx: ExtensionContext,
  owner: SessionSelectionOwner,
  model?: ExtensionContext["model"],
  beforeRequest?: boolean,
) => Promise<EnsureActiveProviderAuthResult>;

export type PersistSelection = (
  owner: SessionSelectionOwner,
  accountName: string | null,
  key?: string,
) => boolean;

export function activeAccountName(owner: SessionSelectionOwner): string | undefined {
  return owner.environmentAccount ?? owner.selectedAccount ?? undefined;
}

export function hasEnvironmentSelection(owner: SessionSelectionOwner): boolean {
  return owner.environmentAccount !== undefined || owner.environmentError !== undefined;
}

export function readEnvironmentAccount(): { account?: string; error?: string } {
  const value = process.env.PI_ACCOUNT;
  if (value === undefined) return {};
  const parsed = parseAccountName(value);
  if (parsed.ok) return { account: parsed.name };
  return {
    error:
      "PI_ACCOUNT must name a saved account (1-64 letters, numbers, dots, underscores, or hyphens). Unset it and restart Pi to restore session selection.",
  };
}
