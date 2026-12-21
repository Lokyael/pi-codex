import type { PanelAccount, PanelOptions } from "./panel.ts";
import type { CodexRequestAuth } from "../quota/client.ts";
import { errorMessage } from "../shared/values.ts";
import type { CheckAllAccountTarget, CodexUsageController } from "../quota/refresh.ts";
import { formatBackoffShort } from "../quota/store.ts";

/** Keep the identity selected in the view, but never capture credentials in a queued request. */
export function panelRefresh(
  rows: PanelAccount[], controller: CodexUsageController, now: () => number,
  resolve: (row: PanelAccount, signal: AbortSignal) => Promise<CodexRequestAuth>,
): PanelOptions["refresh"] {
  return async (name, signal, progress) => {
    if (name !== undefined) {
      const row = rows.find((item) => item.name === name);
      if (!row) throw new Error("Account no longer available.");
      row.issue = undefined;
      row.issueTone = undefined;
      const outcome = await controller.manualRefresh({
        accountKey: row.key, signal, resolveAuth: () => resolve(row, signal),
      });
      if (outcome.status === "cooldown") return { message: `${name}: next refresh in ${Math.ceil(outcome.remainingMs / 1000)}s`, tone: "warning" };
      if (outcome.status === "backoff") return { message: formatBackoffShort(outcome.backoff, now()), tone: "warning" };
      if (outcome.status === "error") return { message: `${name}: ${outcome.message}`, tone: "error" };
      return "";
    }

    // Refresh the active login first without reordering the account list.
    const ordered = rows.toSorted((a, b) => Number(b.active) - Number(a.active));
    const targets: CheckAllAccountTarget[] = ordered.map((row) => ({
      accountKey: row.key, label: row.name, isActive: row.active,
      resolveAuth: async () => {
        try {
          return { status: "ready", auth: await resolve(row, signal) };
        } catch (error) {
          signal.throwIfAborted();
          return { status: row.expired ? "expired" : "error", message: errorMessage(error) };
        }
      },
    }));
    const results = await controller.checkAllAccounts(targets, signal, progress);
    let updated = 0, cached = 0;
    for (const [i, item] of results.entries()) {
      ordered[i].issue = undefined;
      ordered[i].issueTone = undefined;
      if (item.status === "live") updated++;
      else if (item.status === "cached") cached++;
      else if (item.status !== "expired") {
        ordered[i].issue = item.message ?? item.status;
        ordered[i].issueTone = item.status === "error" ? "error" : "warning";
      }
    }
    const skipped = results.length - updated - cached;
    const hasError = results.some((item) => item.status === "error");
    return {
      message: `${updated} updated · ${cached} cached${skipped ? ` · ${skipped} skipped or failed` : ""}`,
      tone: hasError ? "error" : skipped ? "warning" : "info",
    };
  };
}
