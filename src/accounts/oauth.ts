import {
  type AuthEvent,
  type AuthPrompt,
  cleanupSessionResources,
  type LoginOptions,
  type OAuthAuth,
  type OAuthCredential,
} from "@earendil-works/pi-ai";
import {
  type ExtensionCommandContext,
  ExtensionSelectorComponent,
  getAgentDir,
  LoginDialogComponent,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { raceWithSignal } from "../shared/async.ts";

export const CODEX_PROVIDER_ID = "openai-codex";

export type ProviderOwnedOAuth = Pick<OAuthAuth, "login" | "refresh" | "toAuth">;

export type CodexProviderAdapter = {
  id: typeof CODEX_PROVIDER_ID;
  displayName: string;
  oauth: ProviderOwnedOAuth;
  invalidateConnections?: (sessionId?: string) => unknown | Promise<unknown>;
};

export function createCodexProviderAdapter(): CodexProviderAdapter {
  let pending: Promise<ProviderOwnedOAuth> | undefined;
  const load = () => pending ??= import("@earendil-works/pi-ai/providers/all").then(({ builtinProviders }) => {
    const oauth = builtinProviders().find((provider) => provider.id === CODEX_PROVIDER_ID)?.auth.oauth;
    if (!oauth) throw new Error("Pi's built-in Codex OAuth provider is unavailable.");
    return oauth;
  }).catch((error) => {
    pending = undefined;
    throw error;
  });
  return {
    id: CODEX_PROVIDER_ID,
    displayName: "OpenAI Codex",
    invalidateConnections: cleanupSessionResources,
    oauth: {
      login: async (interaction, options) => (await load()).login(interaction, options),
      refresh: async (credential, signal) => (await load()).refresh(credential, signal),
      toAuth: async (credential) => (await load()).toAuth(credential),
    },
  };
}

export async function loginWithOAuthUI(
  ctx: ExtensionCommandContext,
  adapter: CodexProviderAdapter,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const options: LoginOptions = { getDeviceId: () => SettingsManager.create(ctx.cwd, getAgentDir()).getOrCreateDeviceId() };
  if (ctx.mode !== "tui") {
    return adapter.oauth.login({
      signal,
      prompt: (prompt) => promptForOAuth(ctx, prompt, signal),
      notify: (event) => notifyOAuthEvent(ctx, adapter.displayName, event),
    }, options);
  }
  const result = await ctx.ui.custom<NativeOAuthLoginResult>(
    (tui, _theme, _keybindings, done) => {
      const flow = new NativeOAuthLoginFlow(tui, adapter, options, signal, done);
      flow.start();
      return flow;
    },
    { blocked: { kind: "auth", message: `Log in to ${adapter.displayName}` } },
  );
  if (result.ok) return result.credential;
  throw result.error;
}

type NativeOAuthLoginResult = { ok: true; credential: OAuthCredential } | { ok: false; error: unknown };

type NativeOAuthComponent = {
  render: LoginDialogComponent["render"];
  handleInput?(data: string): void;
  invalidate(): void;
  dispose?(): void;
  focused?: boolean;
};

export class NativeOAuthLoginFlow {
  private readonly dialog: LoginDialogComponent;
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private current: NativeOAuthComponent;
  private focusedState = false;
  private completed = false;

  private readonly tui: ConstructorParameters<typeof LoginDialogComponent>[0];
  private readonly oauth: ProviderOwnedOAuth;
  private readonly options: LoginOptions;
  private readonly done: (result: NativeOAuthLoginResult) => void;

  constructor(
    tui: ConstructorParameters<typeof LoginDialogComponent>[0],
    adapter: CodexProviderAdapter,
    options: LoginOptions,
    ownerSignal: AbortSignal,
    done: (result: NativeOAuthLoginResult) => void,
  ) {
    this.tui = tui;
    this.oauth = adapter.oauth;
    this.options = options;
    this.done = done;
    this.dialog = new LoginDialogComponent(tui, adapter.id, () => this.controller.abort(), adapter.displayName);
    this.current = this.dialog;
    this.signal = AbortSignal.any([ownerSignal, this.dialog.signal, this.controller.signal]);
  }

  get focused(): boolean {
    return this.focusedState;
  }

  set focused(value: boolean) {
    this.focusedState = value;
    setComponentFocus(this.current, value);
  }

  start(): void {
    if (this.signal.aborted) {
      this.finish({ ok: false, error: new Error("Login cancelled") });
      return;
    }
    const login = this.oauth.login(
      {
        signal: this.signal,
        prompt: (prompt) => this.prompt(prompt),
        notify: (event) => this.notify(event),
      },
      this.options,
    );
    void abortable(login, this.signal).then(
      (credential) => this.finish({ ok: true, credential }),
      (error) => this.finish({ ok: false, error }),
    );
  }

  render(width: number) {
    return this.current.render(width);
  }

  handleInput(data: string): void {
    this.current.handleInput?.(data);
  }

  invalidate(): void {
    this.current.invalidate();
  }

  dispose(): void {
    this.controller.abort();
    if (this.current !== this.dialog) this.current.dispose?.();
  }

  private async prompt(prompt: AuthPrompt): Promise<string> {
    const signal = prompt.signal ? AbortSignal.any([this.signal, prompt.signal]) : this.signal;
    if (prompt.type === "select") return this.select(prompt, signal);
    const response =
      prompt.type === "manual_code"
        ? this.dialog.showManualInput(prompt.message)
        : this.dialog.showPrompt(prompt.message, prompt.placeholder);
    return abortable(response, signal);
  }

  private select(prompt: Extract<AuthPrompt, { type: "select" }>, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const restore = () => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener("abort", cancel);
        selector.dispose();
        this.show(this.dialog);
        return true;
      };
      const cancel = () => {
        if (!restore()) return;
        reject(new Error("Login cancelled"));
      };
      const selector = new ExtensionSelectorComponent(
        prompt.message,
        prompt.options.map((option) => option.label),
        (label) => {
          if (!restore()) return;
          const id = prompt.options.find((option) => option.label === label)?.id;
          if (id === undefined) reject(new Error("Login cancelled"));
          else resolve(id);
        },
        cancel,
        { tui: this.tui },
      );
      if (signal.aborted) {
        cancel();
        return;
      }
      signal.addEventListener("abort", cancel, { once: true });
      this.show(selector);
    });
  }

  private notify(event: AuthEvent): void {
    if (this.completed) return;
    switch (event.type) {
      case "auth_url":
        this.dialog.showAuth(event.url, event.instructions);
        break;
      case "device_code":
        this.dialog.showDeviceCode(event);
        this.dialog.showWaiting("Waiting for authentication...");
        break;
      case "info":
        this.dialog.showInfo(event.message, event.links);
        break;
      case "progress":
        this.dialog.showProgress(event.message);
        break;
    }
  }

  private show(component: NativeOAuthComponent): void {
    setComponentFocus(this.current, false);
    this.current = component;
    setComponentFocus(this.current, this.focusedState);
    this.tui.requestRender();
  }

  private finish(result: NativeOAuthLoginResult): void {
    if (this.completed) return;
    this.completed = true;
    this.done(result);
  }
}

function setComponentFocus(component: NativeOAuthComponent, focused: boolean): void {
  if ("focused" in component) component.focused = focused;
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return raceWithSignal(operation, signal, () => new Error("Login cancelled"));
}

async function promptForOAuth(
  ctx: ExtensionCommandContext,
  prompt: AuthPrompt,
  loginSignal: AbortSignal,
): Promise<string> {
  const signal = prompt.signal ? AbortSignal.any([loginSignal, prompt.signal]) : loginSignal;
  if (prompt.type === "select") {
    const selected = await ctx.ui.select(
      prompt.message,
      prompt.options.map((option) => option.label),
      { signal, blockedKind: "auth" },
    );
    const id = prompt.options.find((option) => option.label === selected)?.id;
    if (id === undefined) throw new Error("Login cancelled");
    return id;
  }
  const value = await ctx.ui.input(prompt.message, prompt.placeholder ?? "", { signal, blockedKind: "auth" });
  if (value === undefined) throw new Error("Login cancelled");
  return value;
}

function notifyOAuthEvent(ctx: ExtensionCommandContext, providerName: string, event: AuthEvent): void {
  switch (event.type) {
    case "info":
      ctx.ui.notify([event.message, ...(event.links ?? []).map((link) => link.url)].join("\n"), "info");
      break;
    case "auth_url":
      ctx.ui.notify(
        [`Open this URL to login to ${providerName}:`, event.url, event.instructions].filter(Boolean).join("\n"),
        "info",
      );
      break;
    case "device_code":
      ctx.ui.notify(
        [
          `Open this URL and enter the ${providerName} login code:`,
          event.verificationUri,
          `Code: ${event.userCode}`,
        ].join("\n"),
        "info",
      );
      break;
    case "progress":
      ctx.ui.notify(event.message, "info");
      break;
  }
}
