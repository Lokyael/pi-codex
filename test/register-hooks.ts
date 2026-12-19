import { registerHooks } from "node:module";

const source = new URL("../src/", import.meta.url).href;
const stubs = new URL("./pi-stubs.ts", import.meta.url).href;
const mocked = new Set([
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/providers/all",
  "@earendil-works/pi-coding-agent",
]);

delete process.env.PI_ACCOUNT;
globalThis.fetch = async () => { throw new Error("Network disabled in tests. Inject fetchFn."); };
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(source) && mocked.has(specifier)) {
      return { url: stubs, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
