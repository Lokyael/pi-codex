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
