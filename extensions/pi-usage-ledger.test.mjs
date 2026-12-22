/**
 * Integration tests for extensions/pi-usage-ledger.ts and extensions/shared/load-lib.ts.
 * Uses Node's built-in module.registerHooks to stub host Pi modules so TypeScript entry points
 * are parsed and exercised in CI with zero external dependencies.
 * Run: node extensions/pi-usage-ledger.test.mjs
 */
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, "lib");

// Stub Pi host packages before importing extensions/pi-usage-ledger.ts.
let activeLoaders = 0;
let disposedLoaders = 0;
globalThis.__usageLedgerTestHooks = {
  onLoaderStart() { activeLoaders++; },
  onLoaderDispose() { activeLoaders--; disposedLoaders++; },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent" || specifier === "@earendil-works/pi-tui") {
      return { shortCircuit: true, url: `mock://${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock://@earendil-works/pi-coding-agent") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class DynamicBorder { constructor(fn) { this.fn = fn; } }
          export function getMarkdownTheme() { return {}; }
        `,
      };
    }
    if (url === "mock://@earendil-works/pi-tui") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class Container {
            children = [];
            addChild(c) { this.children.push(c); }
            render() { return []; }
            invalidate() {}
          }
          export class Markdown {
            constructor(md) { this.markdown = md; }
            render() { return [this.markdown]; }
            invalidate() {}
          }
          export class CancellableLoader {
            abortController = new AbortController();
            disposed = false;
            constructor(_tui, _sc, _mc, msg) {
              this.message = msg;
              globalThis.__usageLedgerTestHooks.onLoaderStart();
            }
            get signal() { return this.abortController.signal; }
            setMessage(m) { this.message = m; }
            handleInput(data) {
              if (data === "\\x1b") this.abortController.abort();
            }
            dispose() {
              if (!this.disposed) {
                this.disposed = true;
                globalThis.__usageLedgerTestHooks.onLoaderDispose();
              }
            }
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

let pass = 0, fail = 0;
const failures = [];
const eq = (label, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else { fail++; failures.push(`  ${label}\n     -> got ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`); }
};

// 1. load-lib.ts: stages on POSIX, falls back to direct import when process.getuid is unavailable (Windows).
const { stageLib, loadLib } = await import("./shared/load-lib.ts");
{
  const staged = stageLib(LIB);
  const pricingMod = await staged.load("pricing.mjs");
  eq("stageLib loads module on POSIX", typeof pricingMod.priceCall, "function");
  if (process.getuid) {
    eq("stageLib stages into temp dir on POSIX", staged.dir !== LIB, true);
  }

  const origGetuid = process.getuid;
  try {
    Object.defineProperty(process, "getuid", { value: undefined, configurable: true, writable: true });
    const direct = stageLib(LIB);
    eq("without process.getuid (Windows), imports directly from libDir", direct.dir, LIB);
    const mod = await loadLib(LIB, "pricing.mjs");
    eq("direct loadLib returns working module", typeof mod.validatePricing, "function");
  } finally {
    Object.defineProperty(process, "getuid", { value: origGetuid, configurable: true, writable: true });
  }
}

// 2. pi-usage-ledger.ts: command registration, autocomplete, TUI loader disposal, getEntries(), tilde().
const { default: registerExtension } = await import("./pi-usage-ledger.ts");

function createMockPi() {
  const events = new Map();
  const commands = new Map();
  const renderers = new Map();
  const entries = [];
  return {
    events,
    commands,
    renderers,
    entries,
    on(name, fn) { events.set(name, fn); },
    registerCommand(name, opts) { commands.set(name, opts); },
    registerEntryRenderer(type, fn) { renderers.set(type, fn); },
    appendEntry(customType, data) { entries.push({ customType, data }); },
    getSessionName() { return "test-session"; },
  };
}

// PI_USAGE_LEDGER=0 disables registration.
{
  const prev = process.env.PI_USAGE_LEDGER;
  process.env.PI_USAGE_LEDGER = "0";
  try {
    const pi = createMockPi();
    await registerExtension(pi);
    eq("PI_USAGE_LEDGER=0 leaves extension inert", pi.commands.size, 0);
  } finally {
    if (prev === undefined) delete process.env.PI_USAGE_LEDGER;
    else process.env.PI_USAGE_LEDGER = prev;
  }
}

// Active registration, autocomplete, loader disposal, getEntries(), tilde() boundary.
{
  const pi = createMockPi();
  await registerExtension(pi);
  const cmd = pi.commands.get("usage");
  eq("registers /usage command and entry renderer", [Boolean(cmd), pi.renderers.has("usage-report")], [true, true]);

  const topCompletions = cmd.getArgumentCompletions("");
  eq("top-level completions include pricing and recompute", [
    topCompletions.some((c) => c.value === "pricing"),
    topCompletions.some((c) => c.value === "recompute "),
  ], [true, true]);
  const recomputeCompletions = cmd.getArgumentCompletions("recompute ");
  eq("recompute completions include recompute all", recomputeCompletions.some((c) => c.value === "recompute all"), true);

  // TUI run: loader is disposed cleanly, no excess `signal` property, and getEntries() is used (not getBranch()).
  let returnedComponent = null;
  let usedGetEntries = false;
  let usedGetBranch = false;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: process.cwd(),
    model: { provider: "acme", id: "m1" },
    scopedModels: [],
    modelRegistry: { getAvailable: () => [{ provider: "acme", id: "m1", cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } }] },
    sessionManager: {
      getSessionId: () => "sess-1",
      getEntries: () => {
        usedGetEntries = true;
        return [
          { type: "message", message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0005 } } } },
        ];
      },
      getBranch: () => {
        usedGetBranch = true;
        return [];
      },
    },
    ui: {
      notify() {},
      custom(factory) {
        return new Promise((resolve) => {
          const tui = { requestRender() {} };
          const theme = { fg: (_c, s) => s };
          let closed = false;
          const done = (val) => {
            if (closed) return;
            closed = true;
            returnedComponent?.dispose?.();
            resolve(val);
          };
          returnedComponent = factory(tui, theme, {}, done);
        });
      },
    },
  };

  await cmd.handler("2020-01-01", ctx);
  eq("TUI component exposes dispose and no excess signal", [typeof returnedComponent.dispose, "signal" in returnedComponent], ["function", false]);
  eq("CancellableLoader was disposed with zero active loaders left", [activeLoaders, disposedLoaders > 0], [0, true]);
  eq("# This session reads getEntries(), not getBranch()", [usedGetEntries, usedGetBranch], [true, false]);
  eq("session report includes entry cost", pi.entries.at(-1).data.markdown.includes("$0.0005"), true);

  // tilde() must not corrupt sibling paths that share the home prefix (e.g. /Users/foo2).
  const siblingDir = `${homedir()}2`;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = siblingDir;
  try {
    await cmd.handler("pricing", ctx);
    const pricingMd = pi.entries.at(-1).data.markdown;
    eq("tilde() does not mangle sibling home-prefix path", [pricingMd.includes(siblingDir), pricingMd.includes("~2")], [true, false]);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }

  // External dispose cancels cleanly without leaking the loader.
  let cancelledMsg = "";
  const cancelCtx = {
    ...ctx,
    ui: {
      notify(msg) { cancelledMsg = msg; },
      custom(factory) {
        return new Promise((resolve) => {
          const tui = { requestRender() {} };
          const theme = { fg: (_c, s) => s };
          let doneCalled = false;
          const done = (val) => {
            if (doneCalled) return;
            doneCalled = true;
            resolve(val);
          };
          const comp = factory(tui, theme, {}, done);
          comp.handleInput("\x1b");
          comp.dispose();
        });
      },
    },
  };
  await cmd.handler("2020-01-01", cancelCtx);
  eq("Esc cancel notifies and leaves zero active loaders", [cancelledMsg, activeLoaders], ["/usage cancelled", 0]);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) { console.log("\nFAILURES:\n" + failures.join("\n")); process.exit(1); }
