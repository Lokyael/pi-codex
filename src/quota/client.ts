import { createHash, createHmac, randomBytes } from "node:crypto";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { abortError, raceWithSignal } from "../shared/async.ts";
import { asNumber, asObject, nonnegativeInteger, terminalText } from "../shared/values.ts";
import type { QuotaWindow, UsageReport } from "./windows.ts";

export const CODEX_ORIGIN = "https://chatgpt.com";
export const CODEX_USAGE_URL = `${CODEX_ORIGIN}/backend-api/wham/usage`;
export const DEFAULT_USAGE_TIMEOUT_MS = 10_000;
export const MAX_SUCCESS_BODY_BYTES = 64 * 1024;
const MAX_ERROR_BODY_BYTES = 4 * 1024;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1_000;

const AUTH_FINGERPRINT_SALT = randomBytes(32);

export type CodexBackendPayload = {
  plan_type?: unknown;
  rate_limit?: unknown;
  additional_rate_limits?: unknown;
  credits?: unknown;
  rate_limit_reset_credits?: unknown;
};

export interface CodexRequestAuth {
  headers: Record<string, string>;
  fingerprint: string;
  secrets: string[];
}

type CodexHttpErrorKind = "rate_limit" | "server_error" | "timeout" | "network" | "client_error";

export class CodexHttpError extends Error {
  readonly kind: CodexHttpErrorKind;
  readonly retryAfterMs?: number;

  constructor(message: string, options: { kind: CodexHttpErrorKind; retryAfterMs?: number }) {
    super(message);
    this.name = "CodexHttpError";
    this.kind = options.kind;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function buildCodexRequestAuth(
  access: string,
  storedAccountId?: unknown,
  extraSecrets: readonly string[] = [],
): CodexRequestAuth {
  const accountId = verifiedAccountId(access, storedAccountId);
  const authorization = `Bearer ${access}`;
  const headers: Record<string, string> = {
    Authorization: authorization,
    Accept: "application/json",
    "chatgpt-account-id": accountId,
  };
  const secrets = [access, authorization, accountId, ...extraSecrets];
  const fingerprint = createHmac("sha256", AUTH_FINGERPRINT_SALT).update(JSON.stringify(headers)).digest("hex");
  return { headers, fingerprint, secrets };
}

export function hasOfficialCodexOrigin(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === CODEX_ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

export async function fetchCodexUsage(
  auth: CodexRequestAuth,
  signal: AbortSignal,
  timeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch,
  now = Date.now(),
): Promise<UsageReport> {
  const payload = await fetchCodexJson(
    CODEX_USAGE_URL,
    auth,
    signal,
    timeoutMs,
    "Codex usage endpoint",
    { fetchFn, now },
  );
  return normalizeCodexBackendPayload(payload, now);
}

export async function fetchCodexJson(
  url: string,
  auth: CodexRequestAuth,
  signal: AbortSignal,
  timeoutMs: number,
  description: string,
  request: {
    method?: "GET" | "POST";
    body?: Record<string, unknown>;
    fetchFn?: typeof fetch;
    now?: number;
  } = {},
): Promise<Record<string, unknown>> {
  if (!hasOfficialCodexOrigin(url)) {
    throw new Error(`${description} refused a non-ChatGPT origin URL.`);
  }
  if (signal.aborted) throw abortError();
  const fetchFn = request.fetchFn ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort();
  signal.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    // Keep HTTP fingerprint clean: only chatgpt.com same-origin headers, never add custom User-Agent.
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(auth.headers)) {
      if (key.toLowerCase() === "user-agent") continue;
      headers[key] = value;
    }
    if (request.body && !hasHeader(headers, "Content-Type")) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await fetchFn(url, {
        method: request.method ?? "GET",
        headers,
        ...(request.body ? { body: JSON.stringify(request.body) } : {}),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      controller.signal.throwIfAborted();
      throw new CodexHttpError(errorMessage(error, auth.secrets), { kind: "network" });
    }

    if (response.redirected) {
      throw new Error(`${description} refused a redirected response.`);
    }
    // A slow, aborted or broken error body must not erase an already received throttle.
    if (response.status === 429 || response.status === 403 || response.status >= 500) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), request.now ?? Date.now());
      void response.body?.cancel().catch(() => undefined);
      throw new CodexHttpError(`${description} returned ${response.status}.`, {
        kind: response.status >= 500 ? "server_error" : "rate_limit",
        retryAfterMs,
      });
    }

    const text = await readBoundedResponse(
      response,
      response.ok ? MAX_SUCCESS_BODY_BYTES : MAX_ERROR_BODY_BYTES,
      !response.ok,
      description,
      controller.signal,
    );

    controller.signal.throwIfAborted();

    if (!response.ok) {
      const detail = errorMessage(`${response.statusText}: ${text}`, auth.secrets);
      throw new CodexHttpError(
        `${description} returned ${response.status} ${detail}`,
        { kind: "client_error" },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new Error(`${description} returned invalid JSON.`);
    }
    const payload = asObject(parsed);
    if (!payload) throw new Error(`${description} response was not an object.`);
    return payload;
  } catch (error) {
    if (error instanceof CodexHttpError) throw error;
    if (timedOut) {
      throw new CodexHttpError(`Timed out after ${Math.round(timeoutMs / 1000)}s while querying ${description}.`, {
        kind: "timeout",
      });
    }
    if (signal.aborted) throw abortError();
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abortFromCaller);
  }
}

/** Only copy numeric quota fields from the model response, never raw events or headers. */
export function quotaFromCodexResponse(
  source: { event: unknown } | { headers: Record<string, string> },
  capturedAt: number,
): QuotaWindow[] | undefined {
  const event = "event" in source ? asObject(source.event) : undefined;
  if ("event" in source && (event?.type !== "codex.rate_limits" || (event.limit_id && event.limit_id !== "codex"))) return;
  const limits = asObject(event?.rate_limits);
  const window = (position: "primary" | "secondary"): QuotaWindow | undefined => {
    const data = asObject(limits?.[position]);
    const field = (name: string) => "headers" in source
      ? source.headers[`x-codex-${position}-${name.replaceAll("_", "-")}`]
      : data?.[name];
    const used = asNumber(field("used_percent"));
    const minutes = asNumber(field("window_minutes"));
    const reset = asNumber(field("reset_at"));
    if (used === undefined || used < 0 || used > 100 || minutes === undefined || minutes <= 0 ||
        reset === undefined || !Number.isSafeInteger(reset) || reset * 1000 <= capturedAt) return;
    return {
      id: `codex:${position}`, groupId: "codex", groupLabel: "Codex", measuredAt: capturedAt,
      remaining: 100 - used, windowMinutes: Math.ceil(minutes), resetsAt: reset * 1000,
    };
  };
  const primary = window("primary");
  if (!primary) return;
  const secondary = window("secondary");
  return secondary ? [primary, secondary] : [primary];
}

export function normalizeCodexBackendPayload(payload: CodexBackendPayload, capturedAt: number): UsageReport {
  const windows = new Map<string, QuotaWindow>();
  const addGroup = (groupId: string, groupLabel: string, raw: unknown) => {
    if (raw == null) return;
    const group = asObject(raw);
    if (!group) throw new Error("Codex rate limit was not an object.");
    for (const position of ["primary", "secondary"]) {
      const entry = group[`${position}_window`];
      if (entry == null) continue;
      const value = asObject(entry);
      if (!value) throw new Error("Codex rate-limit window was not an object.");
      const used = asNumber(value.used_percent);
      if (used === undefined) continue;
      const id = `${groupId}:${position}`;
      const seconds = asNumber(value.limit_window_seconds);
      const reset = asNumber(value.reset_at);
      windows.set(id, {
        id, groupId, groupLabel, measuredAt: capturedAt,
        remaining: !windows.has(id) && used >= 0 && used <= 100 ? 100 - used : null,
        ...(seconds !== undefined && seconds > 0 && { windowMinutes: Math.ceil(seconds / 60) }),
        ...(reset !== undefined && { resetsAt: reset * 1000 }),
      });
    }
  };
  addGroup("codex", "Codex", payload.rate_limit);

  const additional = Array.isArray(payload.additional_rate_limits) ? payload.additional_rate_limits : [];
  for (const item of additional) {
    const value = asObject(item);
    const label = displayString(value?.limit_name);
    const id = displayString(value?.metered_feature) ?? label;
    if (!value || !id) continue;
    try {
      addGroup(id, label ?? id, value.rate_limit);
    } catch {
      // A malformed optional limit must not hide valid base windows.
    }
  }

  const metrics: UsageReport["metrics"] = [];
  const credits = asObject(payload.credits);
  if (credits?.has_credits === true) {
    if (credits.unlimited === true) {
      metrics.push({ id: "credits", value: "unlimited" });
    } else {
      metrics.push({ id: "credits", value: asNumber(credits.balance) ?? "available" });
    }
  } else if (credits?.has_credits === false) {
    metrics.push({ id: "credits", value: "none" });
  }
  const resetCredits = asObject(payload.rate_limit_reset_credits);
  const resetCount = nonnegativeInteger(resetCredits?.available_count);
  if (resetCount !== undefined) {
    metrics.push({ id: "reset-credits", value: resetCount });
  }
  if (!windows.size && !metrics.length) {
    throw new Error("Codex usage endpoint returned no displayable usage data.");
  }

  const planType = displayString(payload.plan_type);
  return {
    capturedAt,
    windows: [...windows.values()],
    metrics,
    ...(planType ? { notes: [`Plan: ${planType}`] } : {}),
  };
}

function tokenClaims(access: string) {
  try {
    const parts = access.split(".");
    if (parts.length === 3 && parts[1]) return asObject(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
  } catch { return undefined; }
}

export function codexAccountIdFromAccessToken(access: string): string | undefined {
  return validHeaderValue(asObject(tokenClaims(access)?.["https://api.openai.com/auth"])?.chatgpt_account_id);
}

export function verifiedAccountId(access: string, storedAccountId: unknown): string {
  const id = codexAccountIdFromAccessToken(access);
  if (!id) throw new Error("The OpenAI Codex access token did not contain a valid account ID.");
  if (storedAccountId !== undefined && storedAccountId !== id) {
    throw new Error("The OpenAI Codex OAuth credential did not include a matching account ID.");
  }
  return id;
}

// Stable across processes and token rotation. Include the user within a shared workspace.
export function quotaKey(credential: OAuthCredential): string {
  const claims = tokenClaims(credential.access);
  const auth = asObject(claims?.["https://api.openai.com/auth"]);
  const account = validHeaderValue(auth?.chatgpt_account_id);
  const user = validHeaderValue(auth?.chatgpt_user_id) ?? validHeaderValue(claims?.sub);
  const identity = account ? [account, user] : [null, credential.refresh || credential.access];
  return `id:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

export function assertSameAccount(credential: OAuthCredential | undefined, expected: string): asserts credential is OAuthCredential {
  if (!credential) throw new Error("Account no longer available.");
  if (quotaKey(credential) !== expected) throw new Error("Account changed in another process. Select it again.");
}

export function validHeaderValue(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 512) return undefined;
  if (/[^\x20-\x7e]/u.test(value)) return undefined;
  return value;
}

export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(Math.max(seconds * 1_000, 1_000), MAX_RETRY_AFTER_MS);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return undefined;
  const delta = parsedDate - now;
  if (delta <= 0) return undefined;
  return Math.min(Math.max(delta, 1_000), MAX_RETRY_AFTER_MS);
}

function sanitizeDisplayText(value: string, maxChars = 160): string {
  const text = terminalText(value).replace(/\s+/gu, " ").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

export function errorMessage(error: unknown, secrets: readonly string[] = []): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(secret, "<redacted>");
  }
  return sanitizeDisplayText(text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/"(access|refresh|access_token|refresh_token|token|api_key)"\s*:\s*"[^"]+"/gi, '"$1":"<redacted>"')
    .replace(/\b(access|refresh)[_-][A-Za-z0-9._~+/=-]+/gi, "$1-<redacted>"), 600);
}

export async function awaitWithDeadline<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  return raceWithSignal(operation, deadline, () => signal.aborted ? abortError() :
    new DOMException(`Timed out after ${Math.round(timeoutMs / 1000)}s ${description}.`, "TimeoutError"));
}

async function readBoundedResponse(
  response: Response,
  maxBytes: number,
  truncateOverflow: boolean,
  description: string,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  const abort = () => void reader.cancel().catch(() => undefined);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  if (truncated && !truncateOverflow) {
    throw new Error(`${description} response exceeded ${maxBytes} bytes.`);
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks, total));
  return truncated ? `${text}…` : text;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
}

export function displayString(value: unknown): string | undefined {
  return typeof value === "string" ? sanitizeDisplayText(value) || undefined : undefined;
}
