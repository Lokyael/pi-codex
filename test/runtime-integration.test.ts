import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { ModelRegistry, ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelsStoreEntry } from "@earendil-works/pi-ai";
import { AccountStore } from "../src/accounts/store.ts";
import { RuntimeAuthCoordinator } from "../src/accounts/auth.ts";
import { createMockCodexAdapter, InMemoryAccountStorageBackend, makeOAuthCredential, makeTempDir } from "./test-helpers.ts";

it("real Pi keeps late Codex catalog additions, filters GPT versions below 6.2 and rejects proxy endpoints before setting OAuth", async (t) => {
  const tmp = makeTempDir();
  t.after(tmp.cleanup);
  const provider = "openai-codex";
  let catalog: ModelsStoreEntry | undefined;
  const runtime = await ModelRuntime.create({
    modelsPath: null, authPath: join(tmp.dir, "auth.json"), allowModelNetwork: false,
    modelsStore: {
      read: async (id) => id === provider ? catalog : undefined,
      write: async () => {}, delete: async () => {},
    },
  });
  const registry = new ModelRegistry(runtime);
  const ctx = { modelRegistry: registry, sessionManager: {} } as ExtensionContext;
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const login = makeOAuthCredential("mock");
  await store.write({ version: 1, accounts: { work: login } });
  const coordinator = new RuntimeAuthCoordinator(createMockCodexAdapter());
  const base = registry.getAll().find((model) => model.provider === provider)!;
  assert.ok(base);
  const activate = () => coordinator.ensureActive(ctx, store, "work");
  assert.equal((await activate()).status, "active");
  const registration = registry.getRegisteredProviderConfig(provider);
  catalog = {
    models: ["gpt-6.1", "gpt-6.4-test"].map((id) => ({ ...base, id })),
    lastModified: Date.now() + 1e12, checkedAt: Date.now(),
  };
  const { errors } = await runtime.refresh({ allowNetwork: false });
  assert.equal(errors.get(provider), undefined);
  assert.ok(registry.find(provider, "gpt-6.4-test"));
  assert.equal(registry.find(provider, "gpt-6.1"), undefined);
  assert.equal((await activate()).status, "active");
  assert.equal(registry.getRegisteredProviderConfig(provider), registration, "no re-registration on unchanged sync");
  await coordinator.clear(ctx);
  assert.ok(registry.find(provider, "gpt-6.1"));
  registry.registerProvider(provider, { baseUrl: "https://example.invalid" });
  const writes = t.mock.method(runtime, "setRuntimeApiKey");
  assert.equal((await activate()).status, "error");
  assert.ok(!writes.mock.calls.some(({ arguments: args }) => args[1] === login.access));
  await coordinator.clear(ctx);
  assert.equal(registry.getProvider(provider)?.baseUrl, "https://example.invalid");
});
