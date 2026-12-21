import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { assertSameAccount, quotaKey, verifiedAccountId } from "../quota/client.ts";
import { errorMessage } from "../shared/values.ts";
import { hasEnvironmentSelection, type PersistSelection, type SessionSelectionOwner, type SyncCodex } from "../sessions/owner.ts";
import type { EnsureActiveProviderAuthResult } from "./auth.ts";
import { type CodexProviderAdapter, loginWithOAuthUI } from "./oauth.ts";
import { type AccountStore, getOwnCredential, normalizeStoredCredential, parseAccountName } from "./store.ts";
import { abortError } from "../shared/async.ts";

export async function loginAccount(
  ctx: ExtensionCommandContext,
  store: AccountStore,
  adapter: CodexProviderAdapter,
  nameArg: string,
  syncCodex: SyncCodex,
  persistSelection: PersistSelection,
  session: SessionSelectionOwner,
  isCurrent: () => boolean,
): Promise<boolean | void> {
  const parsed = parseAccountName(nameArg);
  if (!parsed.ok) return ctx.ui.notify(parsed.error, "warning");
  const { signal } = session;
  const state = await store.readAsync(signal);
  if (!isCurrent()) return;
  const previous = getOwnCredential(state.accounts, parsed.name);
  if (previous) {
    const confirmed = await ctx.ui.confirm(
      "Replace account",
      `${adapter.displayName} account "${parsed.name}" already exists. Replace it?`, { signal },
    );
    if (!confirmed || !isCurrent()) return;
  }
  ctx.ui.notify(`Starting ${adapter.displayName} login for "${parsed.name}".`, "info");
  let credentialSaved = false;
  try {
    const credential = normalizeStoredCredential(await loginWithOAuthUI(ctx, adapter, signal), parsed.name);
    if (!isCurrent()) return;
    verifiedAccountId(credential.access, credential.accountId);
    await store.update((current) => {
      if (!isCurrent()) throw abortError();
      if (!ctx.isIdle()) throw new Error("Cannot replace a login during an active run.");
      const latest = getOwnCredential(current.accounts, parsed.name);
      if (previous) {
        assertSameAccount(latest, quotaKey(previous));
        if (previous.access !== latest.access || previous.refresh !== latest.refresh) {
          throw new Error("Login changed in another process. Confirm replacement again.");
        }
      } else if (latest) throw new Error("Account created in another process. Confirm replacement first.");
      current.accounts[parsed.name] = credential;
      return current;
    }, signal);
    if (!isCurrent()) return;
    credentialSaved = true;
    if (!hasEnvironmentSelection(session) && !persistSelection(session, parsed.name, quotaKey(credential))) return;
    const result = await syncCodex(ctx, session);
    if (!isCurrent()) return;
    ctx.ui.notify(
      hasEnvironmentSelection(session)
        ? `Saved ${adapter.displayName} account "${parsed.name}". PI_ACCOUNT still controls this process's selection.${result.status === "error" ? " Authentication failed closed; check the selected account." : ""}`
        : formatActivationMessage(adapter, parsed.name, result),
      result.status === "error" ? "error" : "info",
    );
    return result.status === "active" && result.accountName === parsed.name;
  } catch (error) {
    if (!isCurrent()) return;
    const message = errorMessage(error);
    ctx.ui.notify(
      credentialSaved
        ? `${adapter.displayName} account "${parsed.name}" was saved, but this session could not select it: ${message}`
        : `${adapter.displayName} login failed: ${message}`,
      "error",
    );
  }
}

export async function removeAccount(
  ctx: ExtensionCommandContext,
  store: AccountStore,
  name: string,
  expectedKey: string,
  syncCodex: SyncCodex,
  persistSelection: PersistSelection,
  session: SessionSelectionOwner,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  await store.update((state) => {
    if (!isCurrent()) throw abortError();
    if (!ctx.isIdle()) throw new Error("Wait for the current run to finish before removing accounts.");
    assertSameAccount(getOwnCredential(state.accounts, name), expectedKey);
    delete state.accounts[name];
    return state;
  }, session.signal);
  if (!isCurrent()) return;
  const removed = `Removed OpenAI Codex account "${name}".`;
  if (session.environmentAccount === name) {
    await syncCodex(ctx, session);
    if (isCurrent()) ctx.ui.notify(`${removed} PI_ACCOUNT still selects this name.`, "warning");
    return;
  }
  const removedSelection = !hasEnvironmentSelection(session) && !session.error && session.selectedAccount === name;
  if (removedSelection) {
    try {
      if (!persistSelection(session, null)) return;
    } catch (error) {
      if (!isCurrent()) return;
      const result = await syncCodex(ctx, session);
      if (!isCurrent()) return;
      ctx.ui.notify(
        `${removed} Could not clear the session selection: ${errorMessage(error)}${result.status === "error" ? ` (${result.message})` : ""}`,
        "error",
      );
      return;
    }
    await syncCodex(ctx, session);
    if (!isCurrent()) return;
  }
  ctx.ui.notify(removed, "info");
}

function formatActivationMessage(
  adapter: CodexProviderAdapter,
  name: string,
  result: EnsureActiveProviderAuthResult,
): string {
  const label = `Logged in ${adapter.displayName} account "${name}"`;
  if (result.status === "inactive") return `${label} was superseded before activation.`;
  if (result.accountName !== "unknown" && result.accountName !== name) {
    return `${label} was superseded by "${result.accountName}" before activation.`;
  }
  return result.status === "error" ? `${label}, but authentication failed; requests will fail closed: ${result.message}` : `${label}.`;
}
