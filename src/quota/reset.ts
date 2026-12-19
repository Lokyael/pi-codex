import { asObject, nonnegativeInteger } from "../shared/values.ts";
import {
  buildCodexRequestAuth,
  CODEX_ORIGIN,
  type CodexRequestAuth,
  displayString,
  fetchCodexJson,
  validHeaderValue,
} from "./client.ts";
import type { UsageReport } from "./windows.ts";

const CODEX_RESET_CREDITS_URL = `${CODEX_ORIGIN}/backend-api/wham/rate-limit-reset-credits`;
const CODEX_RESET_CONSUME_URL = `${CODEX_RESET_CREDITS_URL}/consume`;
const MAX_RESET_OPTIONS = 32;
const MAX_CREDIT_ID_CHARS = 1_024;

type CodexResetOutcomeCode = "reset" | "nothing_to_reset" | "no_credit" | "already_redeemed";

interface CodexResetOption {
  creditId?: string;
  title: string;
  description: string;
  expiresAt?: number;
}

interface CodexResetAvailability {
  availableCount: number;
  options: CodexResetOption[];
}

interface CodexResetOutcome {
  code: CodexResetOutcomeCode;
  windowsReset: number;
}

export function codexResetCount(report: Pick<UsageReport, "metrics">): number | undefined {
  const value = report.metrics.find((metric) => metric.id === "reset-credits")?.value;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const DEFAULT_RESET = { title: "Full reset", description: "Reset your current usage limits." };

export function resetOptionExpiration(option: CodexResetOption): string {
  if (option.expiresAt === undefined) return "Does not expire.";
  const expiration = new Date(option.expiresAt * 1_000);
  if (Number.isNaN(expiration.getTime())) return "Expiration unavailable.";
  return `Expires ${expiration.toLocaleString()}.`;
}

export function resetConfirmationLines(option: CodexResetOption): string[] {
  return [
    option.title,
    resetOptionExpiration(option),
    option.description,
    "This consumes one earned reset for the current OpenAI Codex account.",
  ];
}

export function formatCodexResetOutcome(
  outcome: CodexResetOutcome,
  remainingCount: number | undefined,
): string {
  const remaining =
    remainingCount === undefined ? "" : ` You have ${remainingCount} ${resetLabel(remainingCount)} left.`;
  if (outcome.code === "reset") return `Usage reset.${remaining}`;
  if (outcome.code === "already_redeemed") return `Usage reset was already completed.${remaining}`;
  if (outcome.code === "nothing_to_reset") {
    return "Your usage does not need a reset right now.";
  }
  return "No usage limit resets are available.";
}

export function resetLabel(count: number): string {
  return count === 1 ? "usage limit reset" : "usage limit resets";
}

export function verifyCodexResetAuth(
  resolvedAccess: string,
  candidate: unknown,
): CodexRequestAuth {
  if (!resolvedAccess) {
    throw new Error("OpenAI Codex OAuth credentials were incomplete.");
  }
  const credential = asObject(candidate);
  if (!credential || credential.type !== "oauth") {
    throw new Error("Usage limit resets require an active OpenAI Codex OAuth account.");
  }
  if (credential.access !== resolvedAccess) {
    throw new Error("The active OpenAI Codex runtime account does not match the verified OAuth credential.");
  }
  const accountId = validHeaderValue(credential.accountId);
  const refresh = credential.refresh;
  if (!accountId || typeof refresh !== "string" || !refresh) {
    throw new Error("The OpenAI Codex OAuth credential did not include a matching account ID.");
  }
  return buildCodexRequestAuth(resolvedAccess, accountId, [refresh]);
}

export async function listCodexResetCredits(
  auth: CodexRequestAuth,
  signal: AbortSignal,
  timeoutMs: number,
  fetchFn: typeof fetch = fetch,
): Promise<CodexResetAvailability> {
  const payload = await fetchCodexJson(
    CODEX_RESET_CREDITS_URL,
    auth,
    signal,
    timeoutMs,
    "Codex usage-limit reset endpoint",
    { fetchFn },
  );
  return normalizeCodexResetCreditsPayload(payload);
}

export async function consumeCodexResetCredit(
  auth: CodexRequestAuth,
  option: CodexResetOption,
  redeemRequestId: string,
  signal: AbortSignal,
  timeoutMs: number,
  fetchFn: typeof fetch = fetch,
): Promise<CodexResetOutcome> {
  if (!redeemRequestId) throw new Error("Codex reset redemption request ID must not be empty.");
  const payload = await fetchCodexJson(
    CODEX_RESET_CONSUME_URL,
    auth,
    signal,
    timeoutMs,
    "Codex usage-limit reset consume endpoint",
    {
      method: "POST",
      body: {
        redeem_request_id: redeemRequestId,
        ...(option.creditId ? { credit_id: option.creditId } : {}),
      },
      fetchFn,
    },
  );
  const code = payload.code;
  if (!isCodexResetOutcomeCode(code)) {
    throw new Error("Codex reset consume endpoint returned an unknown outcome code.");
  }
  const windowsReset = payload.windows_reset === undefined ? 0 : nonnegativeInteger(payload.windows_reset);
  if (windowsReset === undefined) {
    throw new Error("Codex reset consume endpoint returned an invalid windows_reset value.");
  }
  return { code, windowsReset };
}

export function normalizeCodexResetCreditsPayload(payload: Record<string, unknown>): CodexResetAvailability {
  const availableCount = nonnegativeInteger(payload.available_count);
  if (availableCount === undefined) {
    throw new Error("Codex reset credits response returned an invalid available_count.");
  }
  const rawCredits = payload.credits;
  if (rawCredits !== undefined && !Array.isArray(rawCredits)) {
    throw new Error("Codex reset credits response returned invalid credits.");
  }

  const options: CodexResetOption[] = [];
  for (const entry of rawCredits ?? []) {
    const obj = asObject(entry);
    if (!obj) {
      throw new Error("Codex reset credits response contained a malformed credit entry.");
    }
    if (typeof obj.status !== "string" || typeof obj.reset_type !== "string") {
      throw new Error("Codex reset credits response contained an invalid credit entry.");
    }
    if (obj.status === "available" && obj.reset_type === "codex_rate_limits") options.push(normalizeResetOption(obj));
  }
  options.sort((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER));
  options.splice(Math.min(availableCount, MAX_RESET_OPTIONS));

  if (availableCount > 0 && options.length === 0) {
    options.push({ ...DEFAULT_RESET });
  }
  return { availableCount, options };
}

function normalizeResetOption(credit: Record<string, unknown>): CodexResetOption {
  const creditId = credit.id;
  if (typeof creditId !== "string" || !creditId || creditId.length > MAX_CREDIT_ID_CHARS) {
    throw new Error("Codex reset credits response returned an invalid credit ID.");
  }
  let expiresAt: number | undefined;
  if (credit.expires_at !== undefined && credit.expires_at !== null) {
    if (typeof credit.expires_at !== "string") {
      throw new Error("Codex reset credits response returned an invalid expiration time.");
    }
    const parsed = Date.parse(credit.expires_at);
    if (!Number.isFinite(parsed)) {
      throw new Error("Codex reset credits response returned an invalid expiration time.");
    }
    expiresAt = Math.floor(parsed / 1_000);
  }
  const title = displayString(credit.title) ?? DEFAULT_RESET.title;
  const description = displayString(credit.description) ?? DEFAULT_RESET.description;
  return {
    creditId,
    title,
    description,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

function isCodexResetOutcomeCode(value: unknown): value is CodexResetOutcomeCode {
  return value === "reset" || value === "nothing_to_reset" || value === "no_credit" || value === "already_redeemed";
}
