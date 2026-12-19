import type { ModelAuth, ProviderHeaders } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_PROVIDER_ID } from "./oauth.ts";
import { hasOfficialCodexOrigin } from "../quota/client.ts";

export function assertCodexEndpoint(url: string | undefined): void {
  if (!hasOfficialCodexOrigin(url)) {
    throw new Error("Codex OAuth requires an official https://chatgpt.com endpoint.");
  }
}

function assertCodexModel(model: NonNullable<ExtensionContext["model"]>): void {
  if (model.api !== "openai-codex-responses") {
    throw new Error("Use Pi's built-in Codex transport without API overrides.");
  }
  assertCodexEndpoint(model.baseUrl);
}

/** Check the original configuration before installing even the bridge. */
export function assertCodexOrigins(ctx: ExtensionContext): void {
  const registry = ctx.modelRegistry;
  const id = CODEX_PROVIDER_ID;
  for (const url of [registry.getProvider(id)?.baseUrl, registry.getRegisteredProviderConfig(id)?.baseUrl]) {
    if (url !== undefined) assertCodexEndpoint(url);
  }
  if (ctx.model?.provider === id) assertCodexModel(ctx.model);
  for (const model of registry.getAll()) {
    if (model.provider === id) assertCodexModel(model);
  }
}

function verifyHeaders(actual: ProviderHeaders | undefined, expected: ProviderHeaders | undefined): void {
  if (!expected) return;
  const entries = Object.entries(actual ?? {});
  for (const [name, value] of Object.entries(expected)) {
    const matches = entries.filter(([key]) => key.toLowerCase() === name.toLowerCase());
    if (value === null ? matches.length !== 0 : matches.length !== 1 || matches[0][1] !== value) {
      throw new Error("Pi did not apply the runtime Codex headers.");
    }
  }
}

/** Codex writes its own Authorization header. Do not emulate other transports' header precedence. */
export async function resolveRuntimeModelAccess(
  ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>, expectedHeaders?: ProviderHeaders,
): Promise<string> {
  assertCodexModel(model);
  const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!resolved.ok || !resolved.apiKey) throw new Error("Could not resolve Codex runtime authentication.");
  if (resolved.baseUrl !== undefined) assertCodexEndpoint(resolved.baseUrl);
  for (const [name, value] of Object.entries(resolved.headers ?? {})) {
    if (name.toLowerCase() === "authorization" && value != null && value !== `Bearer ${resolved.apiKey}`) {
      throw new Error("Conflicting Codex authorization header.");
    }
  }
  verifyHeaders(resolved.headers, expectedHeaders);
  return resolved.apiKey;
}

export async function verifyModelApiKeyAuth(
  ctx: ExtensionContext,
  auth: ModelAuth,
  signal: AbortSignal,
  availableModelIds?: readonly string[],
): Promise<void> {
  const registered = ctx.modelRegistry.getRegisteredProviderConfig(CODEX_PROVIDER_ID);
  if (auth.baseUrl && registered?.baseUrl !== auth.baseUrl) throw new Error("Pi did not retain the runtime Codex endpoint.");
  verifyHeaders(registered?.headers, auth.headers);
  const allowed = availableModelIds ? new Set(availableModelIds) : undefined;
  const models = ctx.modelRegistry.getAll()
    .filter((model) => model.provider === CODEX_PROVIDER_ID && (!allowed || allowed.has(model.id)));
  if (ctx.model?.provider === CODEX_PROVIDER_ID && !models.includes(ctx.model)) models.push(ctx.model);
  for (const model of models) {
    signal.throwIfAborted();
    if (auth.baseUrl && model.baseUrl !== auth.baseUrl) throw new Error("Pi did not apply the runtime Codex endpoint.");
    const access = await resolveRuntimeModelAccess(ctx, model, auth.headers);
    signal.throwIfAborted();
    if (access !== auth.apiKey) throw new Error("Pi could not verify the runtime Codex model authentication.");
  }
}
