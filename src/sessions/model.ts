import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER_ID } from "../accounts/oauth.ts";
import { abortableDelay } from "../shared/async.ts";

const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Local-only retries (no network): the dynamic model catalog may finish loading just after session_start. */
const DEFAULT_BIND_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000];

type AutoBindResult =
  | { status: "bound"; model: NonNullable<ExtensionContext["model"]> }
  | { status: "skipped" }
  | { status: "failed"; reason: string };

/** Pi 1.10's agent core supplies unknown/unknown when startup found no authenticated model. */
export function selectedModel(ctx: ExtensionContext): ExtensionContext["model"] {
  const model = ctx.model;
  return model?.provider === "unknown" && model.id === "unknown" ? undefined : model;
}

// Ranking must consider the same model that Pi will bind after OAuth, even at unknown/unknown.
export function startupModel(pi: ExtensionAPI, ctx: ExtensionContext) {
  const selected = selectedModel(ctx);
  if (selected) return selected;
  const { modelId } = bindingTarget(pi, ctx);
  if (modelId) return ctx.modelRegistry.find(CODEX_PROVIDER_ID, modelId) ?? { provider: CODEX_PROVIDER_ID, id: modelId };
}

function bindingTarget(pi: ExtensionAPI, ctx: ExtensionContext) {
  const settings = pi.getSettings();
  const branch = ctx.sessionManager.getBranch();
  let prior: { provider: string; modelId: string } | undefined;
  for (const entry of branch) {
    if (entry.type === "model_change") prior = entry;
    else if (entry.type === "message" && entry.message.role === "assistant") {
      prior = { provider: entry.message.provider, modelId: entry.message.model };
    }
  }
  // Without a model Pi records a synthetic "off" even on an otherwise empty branch.
  const priorThinking = prior && branch.findLast((entry) => entry.type === "thinking_level_change");
  const provider = prior?.provider ?? settings.defaultProvider;
  return {
    modelId: provider === CODEX_PROVIDER_ID ? prior?.modelId ?? settings.defaultModel?.trim() : undefined,
    thinkingLevel: priorThinking?.thinkingLevel ?? settings.defaultThinkingLevel?.trim(),
  };
}

export async function tryAutoBindDefaultCodexModel(params: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  isModelAvailable: (modelId: string) => boolean;
  isOwnerCurrent: () => boolean;
  setAutoBinding: (active: boolean) => void;
  isAutoBinding: () => boolean;
  signal: AbortSignal;
  retryDelaysMs?: readonly number[];
}): Promise<AutoBindResult> {
  const { pi, ctx, isModelAvailable, isOwnerCurrent, setAutoBinding, isAutoBinding, signal } = params;
  if (selectedModel(ctx) || isAutoBinding()) return { status: "skipped" };
  const cancelled = { status: "failed", reason: "session was replaced or closed" } as const;

  const { modelId, thinkingLevel } = bindingTarget(pi, ctx);
  if (!modelId) return { status: "skipped" };

  const delays = params.retryDelaysMs ?? DEFAULT_BIND_RETRY_DELAYS_MS;
  let lastReason = "unknown";
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (!isOwnerCurrent() || signal.aborted) return cancelled;
    if (selectedModel(ctx)) return { status: "skipped" };

    const model = ctx.modelRegistry.find(CODEX_PROVIDER_ID, modelId);
    if (!model) {
      lastReason = `model "${modelId}" is not in Pi's model registry yet`;
    } else if (!isModelAvailable(model.id)) {
      // Account entitlement is static for this session; retrying cannot help.
      return { status: "failed", reason: `model "${modelId}" is not available to the active account` };
    } else {
      setAutoBinding(true);
      try {
        let bound = false;
        try {
          bound = await pi.setModel(model);
          if (!bound) lastReason = "pi.setModel() rejected the model (no usable credential yet)";
        } catch (error) {
          lastReason = `pi.setModel() threw: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (!isOwnerCurrent() || signal.aborted) return cancelled;
        if (bound) {
          if (thinkingLevel && VALID_THINKING_LEVELS.has(thinkingLevel)) {
            try {
              await pi.setThinkingLevel(thinkingLevel as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
            } catch {
              // Thinking level is optional; never fail startup binding if unsupported by the model.
            }
          }
          return { status: "bound", model: selectedModel(ctx) ?? model };
        }
      } finally {
        setAutoBinding(false);
      }
    }

    const delayMs = delays[attempt];
    if (delayMs === undefined) break;
    try {
      await abortableDelay(delayMs, signal);
    } catch {
      return cancelled;
    }
  }
  return { status: "failed", reason: lastReason };
}
