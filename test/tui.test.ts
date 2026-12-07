import assert from "node:assert/strict";
import test from "node:test";

import tuiPlugin from "../src/tui.js";

function createTuiHarness(opts: {
  directory?: string;
  toggleResult?: unknown;
  statusResult?: unknown;
  throwOnCall?: boolean;
} = {}) {
  let layerFactory: (() => any) | undefined;
  let notifyHandler: ((event: any) => void) | undefined;
  let unsubscribed = false;
  const toasts: any[] = [];
  const alerts: any[] = [];

  const context = {
    location: { directory: opts.directory ?? "/workspace" },
    client: {
      rpc: () => ({
        toggle: async () => {
          if (opts.throwOnCall) throw new Error("rpc down");
          return opts.toggleResult ?? { enabled: false, message: "Sandbox disabled" };
        },
        status: async () => {
          if (opts.throwOnCall) throw new Error("rpc down");
          return (
            opts.statusResult ?? {
              enabled: true,
              initialized: true,
              summary: "Sandbox: 10 domains, 2 write paths",
              details: "Sandbox Configuration\n...",
            }
          );
        },
        events: {
          on: (_name: string, cb: (event: any) => void) => {
            notifyHandler = cb;
            return () => {
              unsubscribed = true;
            };
          },
        },
      }),
    },
    keymap: {
      layer: (factory: () => any) => {
        layerFactory = factory;
      },
    },
    ui: {
      toast: {
        show: (toast: any) => toasts.push(toast),
      },
      dialog: {
        alert: async (alert: any) => alerts.push(alert),
      },
    },
  };

  return {
    toasts,
    alerts,
    getLayer: () => layerFactory?.(),
    emitNotify: (event: any) => notifyHandler?.(event),
    isUnsubscribed: () => unsubscribed,
    start: () => tuiPlugin.setup(context as any),
  };
}

test("tui plugin registers Alt+S toggle and status palette command", async () => {
  const h = createTuiHarness({
    toggleResult: { enabled: false, message: "Sandbox disabled" },
    statusResult: { summary: "Sandbox: active", details: "Details here" },
  });
  const cleanup = await h.start();

  const layer = h.getLayer();
  assert.equal(layer.mode, "global");
  assert.deepEqual(layer.bindings, ["sandbox.toggle"]);

  const toggleCmd = layer.commands.find((c: any) => c.id === "sandbox.toggle");
  const statusCmd = layer.commands.find((c: any) => c.id === "sandbox.status");
  assert.equal(toggleCmd.bind, "alt+s");

  await toggleCmd.run();
  assert.equal(h.toasts.length, 0);

  await statusCmd.run();
  assert.deepEqual(h.alerts.at(-1), {
    title: "Sandbox: active",
    message: "Details here",
  });

  await cleanup?.();
  assert.equal(h.isUnsubscribed(), true);
});

test("tui plugin filters notify events by location and surfaces RPC errors as error toasts", async () => {
  const h = createTuiHarness({ directory: "/project-a", throwOnCall: true });
  await h.start();

  // Different directory is ignored.
  h.emitNotify({
    location: { directory: "/project-b" },
    data: { variant: "warning", message: "ignore me" },
  });
  assert.equal(h.toasts.length, 0);

  // Matching directory shows toast.
  h.emitNotify({
    location: { directory: "/project-a" },
    data: { variant: "warning", title: "Warn", message: "watch out" },
  });
  assert.deepEqual(h.toasts.at(-1), {
    variant: "warning",
    title: "Warn",
    message: "watch out",
  });

  // RPC failures surface as error toasts.
  const layer = h.getLayer();
  await layer.commands.find((c: any) => c.id === "sandbox.toggle").run();
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.ok(h.toasts.at(-1).message.includes("rpc down"));

  await layer.commands.find((c: any) => c.id === "sandbox.status").run();
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.ok(h.toasts.at(-1).message.includes("Failed to read sandbox status"));

  // Info variant notify maps to info toast.
  h.emitNotify({
    location: { directory: "/project-a" },
    data: { variant: "info", message: "all good" },
  });
  assert.equal(h.toasts.at(-1).variant, "info");

  // Unknown variant falls back to info toast.
  h.emitNotify({
    location: { directory: "/project-a" },
    data: { variant: "unknown", message: "fallback variant" },
  });
  assert.equal(h.toasts.at(-1).variant, "info");
});
