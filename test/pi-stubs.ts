import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "pi-codex-agent-"));
process.once("exit", () => rmSync(tmp, { recursive: true, force: true }));
let stubAgentDir = tmp;

export function setTestAgentDir(dir: string): void {
  stubAgentDir = dir;
}

export function resetPiStubs(): void {
  stubAgentDir = tmp;
}

export function getAgentDir(): string {
  return stubAgentDir;
}

export function cleanupSessionResources(): void {}

export function builtinProviders() {
  return [];
}

export function clampThinkingLevel(
  model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> },
  level: string,
): string {
  if (!model.reasoning) return "off";
  const order = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const supported = order.filter((item) => {
    const mapped = model.thinkingLevelMap?.[item];
    if (mapped === null) return false;
    if (item === "xhigh" || item === "max") return mapped !== undefined;
    return true;
  });
  if (supported.includes(level)) return level;
  const idx = order.indexOf(level);
  if (idx === -1) return supported[0] ?? "off";
  for (let i = idx; i < order.length; i += 1) {
    if (supported.includes(order[i])) return order[i];
  }
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (supported.includes(order[i])) return order[i];
  }
  return supported[0] ?? "off";
}

export class SettingsManager {
  static create(_cwd: string, _agentDir: string): SettingsManager {
    return new SettingsManager();
  }
  getOrCreateDeviceId(): string {
    return "test-device-id";
  }
}

export class LoginDialogComponent {
  readonly signal = new AbortController().signal;
  focused = false;
  render(): string[] { return []; }
  invalidate(): void {}
  showAuth(_url: string, _instructions?: string): void {}
  showDeviceCode(_event: unknown): void {}
  showWaiting(_message: string): void {}
  showInfo(_message: string, _links?: unknown): void {}
  showProgress(_message: string): void {}
  showManualInput(_message: string): Promise<string> {
    return Promise.resolve("manual-code");
  }
  showPrompt(_message: string, _placeholder?: string): Promise<string> {
    return Promise.resolve("prompt-value");
  }
}

export class ExtensionSelectorComponent {
  focused = false;
  render(): string[] { return []; }
  invalidate(): void {}
  dispose(): void {}
}
