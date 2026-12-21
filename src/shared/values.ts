import { stripVTControlCharacters } from "node:util";

/** Terminal output is single-line. A truncated OSC or CSI must not expose its payload. */
export function terminalText(value: string): string {
  const text = value.replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/gu, "")
    .replace(/(?:\x1b\[|\x9b)[^@-~]*(?:[@-~]|$)/gu, "");
  return stripVTControlCharacters(text).replace(/[\t\n\r\u2028\u2029]/gu, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === "string" && value.trim()) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function nonnegativeInteger(value: unknown): number | undefined {
  const n = asNumber(value);
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export function sanitizeDisplayText(value: string, maxChars = 160): string {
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
