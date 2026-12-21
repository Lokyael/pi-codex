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
      "替换账户",
      `${adapter.displayName} 账户 "${parsed.name}" 已存在，确认替换？`, { signal },
    );
    if (!confirmed || !isCurrent()) return;
  }
  ctx.ui.notify(`正在启动 ${adapter.displayName} 登录："${parsed.name}"。`, "info");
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
        ? `已保存 ${adapter.displayName} 账户 "${parsed.name}"，PI_ACCOUNT 仍控制当前会话。${result.status === "error" ? "认证失败（已阻止请求），请检查所选账户。" : ""}`
        : formatActivationMessage(adapter, parsed.name, result),
      result.status === "error" ? "error" : "info",
    );
    return result.status === "active" && result.accountName === parsed.name;
  } catch (error) {
    if (!isCurrent()) return;
    const message = errorMessage(error);
    ctx.ui.notify(
      credentialSaved
        ? `${adapter.displayName} 账户 "${parsed.name}" 已保存，但当前会话无法选中：${message}`
        : `${adapter.displayName} 登录失败：${message}`,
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
  const removed = `已删除 OpenAI Codex 账户 "${name}"。`;
  if (session.environmentAccount === name) {
    await syncCodex(ctx, session);
    if (isCurrent()) ctx.ui.notify(`${removed} PI_ACCOUNT 仍指向该名称。`, "warning");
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
        `${removed} 无法清除会话选择：${errorMessage(error)}${result.status === "error" ? `（${result.message}）` : ""}`,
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
  const label = `已登录 ${adapter.displayName} 账户 "${name}"`;
  if (result.status === "inactive") return `${label}，但在激活前已被取代。`;
  if (result.accountName !== "unknown" && result.accountName !== name) {
    return `${label}，但在激活前已被 "${result.accountName}" 取代。`;
  }
  return result.status === "error" ? `${label}，但认证失败，后续请求将被阻止：${result.message}` : `${label}。`;
}
