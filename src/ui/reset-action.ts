import { randomUUID } from "node:crypto";
import { isAbortError } from "../shared/async.ts";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runTask } from "@narumitw/pi-tui-kit";
import {
  codexResetCount, consumeCodexResetCredit, formatCodexResetOutcome,
  listCodexResetCredits, resetConfirmationLines, resetLabel, resetOptionExpiration,
} from "../quota/reset.ts";
import {
  awaitWithDeadline, CodexHttpError, type CodexRequestAuth,
} from "../quota/client.ts";
import { errorMessage } from "../shared/values.ts";
import { CODEX_PROVIDER_ID } from "../accounts/oauth.ts";
import type { CodexUsageController } from "../quota/refresh.ts";
import { formatBackoffShort, isActiveBackoff } from "../quota/store.ts";

// Keep the same idempotency key across panel invocations until a redemption is acknowledged.
const pendingRedemptions = new WeakMap<CodexUsageController, Map<string, string>>();

export async function redeemReset(ctx: ExtensionCommandContext, usage: CodexUsageController, options: {
  account: string;
  key: string;
  signal: AbortSignal;
  isCurrent(): boolean;
  syncAuth(signal: AbortSignal): Promise<void>;
  resetAuth(): Promise<CodexRequestAuth>;
  usageAuth(): Promise<CodexRequestAuth>;
  now(): number;
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<void> {
  if (ctx.model?.provider !== CODEX_PROVIDER_ID || !options.isCurrent()) return;
  const { account, timeoutMs, fetchFn } = options;
  const model = ctx.model.id;
  const task = async <T>(label: string, action: (signal: AbortSignal) => Promise<T>, cancellable = true) => {
    const result = await runTask<T, ExtensionCommandContext>(ctx, {
      label, signal: options.signal, isCurrent: options.isCurrent, cancellable,
      // Record a received throttle even if the TUI discards the result on Esc/dispose.
      task: async ({ signal }) => {
        try { return await action(signal); }
        catch (error) {
          if (error instanceof CodexHttpError) {
            await usage.cacheStore.recordFailure({ error, now: options.now() }).catch(() => undefined);
          }
          throw error;
        }
      },
    });
    if (result.kind === "error") throw result.error;
    return result.kind === "completed" ? result.value : undefined;
  };
  const checkBackoff = async (signal: AbortSignal) => {
    const cache = await usage.cacheStore.readAsync(signal);
    const now = options.now();
    const backoff = isActiveBackoff(cache, now);
    if (backoff) throw new Error(formatBackoffShort(backoff, now));
  };
  const verify = async (signal: AbortSignal, previous?: CodexRequestAuth) => {
    const auth = await awaitWithDeadline(options.resetAuth(), signal, timeoutMs, "verifying Codex reset authentication");
    if (!options.isCurrent() || ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== model ||
        (previous && previous.fingerprint !== auth.fingerprint)) {
      throw new Error("The active Codex model or account changed; the reset was not used.");
    }
    return auth;
  };
  let consuming = false;
  try {
    const loaded = await task("Checking usage limit resets…", async (signal) => {
      await checkBackoff(signal);
      await options.syncAuth(signal);
      const auth = await verify(signal);
      await checkBackoff(signal);
      const availability = await listCodexResetCredits(auth, signal, timeoutMs, fetchFn);
      await verify(signal, auth);
      return { availability, auth };
    });
    if (!loaded || !options.isCurrent()) return;
    const { auth, availability } = loaded;
    if (!availability.availableCount) {
      ctx.ui.notify("No usage limit resets available.", "info");
      return;
    }
    let index = 0;
    if (availability.options.length > 1) {
      const labels = availability.options.map((item, i) => `${i + 1}. ${item.title} — ${resetOptionExpiration(item)}`);
      const picked = await ctx.ui.select(`${availability.availableCount} ${resetLabel(availability.availableCount)} available`,
        labels, { signal: options.signal });
      index = picked === undefined ? -1 : labels.indexOf(picked);
    }
    const chosen = availability.options[index];
    if (!chosen || !options.isCurrent()) return;
    const confirmed = await ctx.ui.confirm(`Use a reset for ${account}?`, resetConfirmationLines(chosen).join("\n"),
      { signal: options.signal });
    if (!confirmed || !options.isCurrent()) return;

    const pending = pendingRedemptions.get(usage) ?? new Map<string, string>();
    pendingRedemptions.set(usage, pending);
    const key = JSON.stringify([options.key, chosen.creditId]);
    const id = pending.get(key) ?? randomUUID();
    pending.set(key, id);
    const result = await task("Resetting your usage…", async (signal) => {
      await checkBackoff(signal);
      const current = await verify(signal, auth);
      await checkBackoff(signal);
      if (!options.isCurrent() || ctx.model?.provider !== CODEX_PROVIDER_ID || ctx.model.id !== model) return;
      consuming = true;
      const outcome = await consumeCodexResetCredit(current, chosen, id, signal, timeoutMs, fetchFn);
      pending.delete(key);
      if (outcome.code === "reset" || outcome.code === "already_redeemed") {
        // A local statistics write failure must not report an acknowledged redemption as failed.
        await usage.cacheStore.interruptCapacity(options.key, options.now()).catch(() => undefined);
      }
      const refreshed = outcome.code === "reset" && options.isCurrent() ? await usage.manualRefresh({
        accountKey: options.key, signal, resolveAuth: options.usageAuth, bypassCooldown: true,
      }).catch(() => undefined) : undefined;
      return formatCodexResetOutcome(outcome, refreshed?.status === "live" ? codexResetCount(refreshed.report) : undefined);
    }, false);
    if (result && options.isCurrent()) ctx.ui.notify(result, "info");
  } catch (error) {
    if (!isAbortError(error) && options.isCurrent()) {
      ctx.ui.notify(consuming
        ? `Couldn't reset usage: ${errorMessage(error)}. Choose Redeem reset credit again to retry the same request.`
        : `Reset unavailable: ${errorMessage(error)}`, "error");
    }
  }
}
