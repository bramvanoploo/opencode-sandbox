import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const Module = require("node:module");

function loadGuiPlugin() {
  const renderedComponents: Array<{ comp: unknown; props: Record<string, any> }> = [];
  const originalLoad = Module._load;
  const ComposerPillToken = { kind: "registry", id: "composer.pill" };
  const TitlebarItemToken = { kind: "registry", id: "titlebar.item" };
  const CommandToken = { kind: "registry", id: "command" };
  const SettingsPageToken = { kind: "registry", id: "settings.page" };
  const StyleToken = { kind: "registry", id: "style" };

  Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "@opencode/plugin/gui") {
      return {
        Command: CommandToken,
        ComposerPill: ComposerPillToken,
        SettingsPage: SettingsPageToken,
        Style: StyleToken,
        TitlebarItem: TitlebarItemToken,
        Plugin: { define: (def: unknown) => def },
      };
    }
    if (request === "@opencode/plugin/rpc") {
      return {
        Rpc: { define: (spec: unknown) => spec },
      };
    }
    if (request === "solid-js") {
      return {
        createSignal<T>(initial: T) {
          let value = initial;
          const get = () => value;
          const set = (next: T | ((prev: T) => T)) => {
            value = typeof next === "function" ? (next as (prev: T) => T)(value) : next;
            return value;
          };
          return [get, set];
        },
        createEffect(fn: () => void) {
          fn();
        },
        For(props: { each?: unknown[]; children: (item: unknown) => unknown }) {
          return (props.each ?? []).map(props.children);
        },
      };
    }
    if (request === "solid-js/web") {
      const createMockNode = (): any => {
        const node: Record<string, any> = { style: {}, setAttribute: () => {} };
        Object.defineProperty(node, "firstChild", { get: () => createMockNode() });
        Object.defineProperty(node, "nextSibling", { get: () => createMockNode() });
        return node;
      };
      return {
        template: () => () => createMockNode(),
        insert: () => {},
        createComponent: (comp: unknown, props: Record<string, any>) => {
          renderedComponents.push({ comp, props });
          if (props && typeof props === "object" && "children" in props) {
            void props.children;
          }
          if (typeof comp === "function") {
            comp(props);
          }
          return { comp, props };
        },
        memo: (fn: () => unknown) => fn(),
        setAttribute: () => {},
        effect: (fn: (prev: any) => any, init?: any) => fn(init ?? {}),
        style: () => {},
        setProperty: () => {},
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve("../../dist/gui-experimental.cjs");
    delete require.cache[resolved];
    const mod = require(resolved);
    return {
      plugin: mod.default ?? mod,
      renderedComponents,
      tokens: { ComposerPillToken, TitlebarItemToken, CommandToken, SettingsPageToken },
    };
  } finally {
    Module._load = originalLoad;
  }
}

function createGuiHarness(
  opts: {
    directory?: string;
    initialEnabled?: boolean;
    initialSessionGrants?: number;
    throwOnToggle?: boolean;
    throwOnStatus?: boolean;
  } = {},
) {
  const { plugin, renderedComponents, tokens } = loadGuiPlugin();
  let enabled = opts.initialEnabled ?? true;
  let readOnly = false;
  let sessionGrantCount = opts.initialSessionGrants ?? 0;
  let persistAlwaysTo: "project" | "global" | "session" = "session";
  let sandboxUserShell = true;
  let statusCalls = 0;
  let closedDialogs = 0;
  const toasts: any[] = [];
  const dialogs: any[] = [];
  const openedLinks: any[] = [];
  const openedSettings: string[] = [];
  const additions = new Map<unknown, any[]>();
  const notifyListeners: Array<(ev: any) => void> = [];
  let unsubscribed = false;

  const session = opts.directory ? { directory: opts.directory } : undefined;
  const ctx = {
    id: "opencode-sandbox",
    icons: {
      lockClosed: "plugin:lockClosed",
      lockOpen: "plugin:lockOpen",
    },
    signal: new AbortController().signal,
    appearance: { font: () => "monospace" },
    sessions: {
      current: () => session,
    },
    layout: {
      settings: (tab: string) => {
        openedSettings.push(tab);
      },
    },
    links: {
      open: (link: any) => {
        openedLinks.push(link);
      },
    },
    toast: {
      show: (toast: any) => {
        toasts.push(toast);
        return { dismiss: () => {} };
      },
    },
    dialogs: {
      open: (render: (dialog: { close: () => void }) => unknown) => {
        const handle = {
          close: () => {
            closedDialogs++;
          },
        };
        dialogs.push(render(handle));
        return handle;
      },
    },
    ui: {
      Dialog: (props: any) => props,
      Button: (props: any) => props,
      SettingsLayout: (props: any) => props,
      SettingsSection: (props: any) => props,
      SettingsRow: (props: any) => props,
      Switch: (props: any) => props,
      Select: (props: any) => props,
      TextInput: (props: any) => props,
    },
    add: (registry: unknown, item: unknown) => {
      const list = additions.get(registry) ?? [];
      list.push(item);
      additions.set(registry, list);
      return () => {};
    },
    client: {
      rpc: () => ({
        status: async () => {
          statusCalls++;
          if (opts.throwOnStatus) throw new Error("status unreachable");
          const snapshot = {
            enabled,
            sandboxUserShell,
            enableAccessRequestTool: false,
            loadProjectConfig: true,
            persistAlwaysTo,
            networkDisabled: false,
            allowLocalBinding: false,
            allowAllUnixSockets: false,
            allowSSHAgentSocket: false,
            sshProxy: true,
            filesystemDisabled: false,
            denyMandatoryCwdFiles: true,
            allowedDomains: ["github.com"],
            deniedDomains: [],
            allowedPorts: [],
            allowUnixSockets: [],
            allowRead: ["."],
            denyRead: [],
            allowWrite: ["."],
            denyWrite: [".env"],
            ignoreViolations: [],
          };
          return {
            enabled,
            initialized: enabled,
            readOnly,
            sessionGrantCount,
            projectPath: "/proj-a/.opencode/sandbox.json",
            globalPath: "/home/user/.config/opencode/sandbox.json",
            projectConfigExists: true,
            globalConfigExists: true,
            summary: enabled ? "Sandbox active" : "Sandbox disabled",
            details: "Detailed rules",
            auditLog: [
              {
                timestamp: Date.now(),
                kind: "write",
                target: ".env",
                action: "denied",
                detail: "denyWrite",
              },
            ],
            settings: snapshot,
            globalSettings: snapshot,
          };
        },
        toggle: async () => {
          if (opts.throwOnToggle) throw new Error("rpc offline");
          enabled = !enabled;
          if (!enabled) readOnly = false;
          return {
            enabled,
            message: enabled ? "Sandbox enabled" : "Sandbox disabled",
          };
        },
        setReadOnly: async (input?: { readOnly?: boolean }) => {
          readOnly = typeof input?.readOnly === "boolean" ? input.readOnly : !readOnly;
          return { readOnly, message: readOnly ? "Read-only on" : "Read-only off" };
        },
        resetSession: async () => {
          const cleared = sessionGrantCount;
          sessionGrantCount = 0;
          return { cleared, message: `Cleared ${cleared}` };
        },
        updateSettings: async (patch: any) => {
          if (typeof patch?.enabled === "boolean") enabled = patch.enabled;
          if (typeof patch?.sandboxUserShell === "boolean") sandboxUserShell = patch.sandboxUserShell;
          if (patch?.persistAlwaysTo) persistAlwaysTo = patch.persistAlwaysTo;
          return { ok: true, message: "Saved" };
        },
        events: {
          on: (name: string, cb: (ev: any) => void) => {
            if (name === "notify") notifyListeners.push(cb);
            return () => {
              unsubscribed = true;
            };
          },
        },
      }),
    },
  };

  return {
    start: async () => {
      const cleanup = plugin.setup(ctx);
      await new Promise((r) => setTimeout(r, 0));
      return cleanup as () => void;
    },
    getComposerPill: () => {
      const item = additions.get(tokens.ComposerPillToken)?.[0];
      return item.show({ session });
    },
    getTitlebarItem: () => {
      const fn = additions.get(tokens.TitlebarItemToken)?.[0];
      return fn();
    },
    getSettingsPage: () => additions.get(tokens.SettingsPageToken)?.[0],
    getCommands: () =>
      (additions.get(tokens.CommandToken) ?? []).map((entry) =>
        typeof entry === "function" ? entry() : entry,
      ),
    emitNotify: (ev: any) => {
      for (const cb of notifyListeners) cb(ev);
    },
    toasts,
    dialogs,
    renderedComponents,
    openedLinks,
    openedSettings,
    getStatusCalls: () => statusCalls,
    getClosedDialogs: () => closedDialogs,
    isUnsubscribed: () => unsubscribed,
  };
}

test("gui plugin registers ComposerPill, TitlebarItem, SettingsPage, Commands, and Status Dialog", async () => {
  const h = createGuiHarness({
    directory: "/proj-a",
    initialEnabled: true,
    initialSessionGrants: 2,
  });
  const cleanup = await h.start();

  const pillBefore = h.getComposerPill();
  assert.equal(pillBefore.icon, "lock");
  assert.equal(pillBefore.tone, "success");
  assert.equal(pillBefore.label, "Sandbox · 2 temp");
  assert.equal(pillBefore.rows.find((r: any) => r.id === "status").detail, "OS enforced");

  // Read-only row toggles read-only mode.
  pillBefore.rows.find((r: any) => r.id === "readonly").run();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getComposerPill().label, "Read-only · 2 temp");

  // Reset row clears session grants.
  pillBefore.rows.find((r: any) => r.id === "reset").run();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getComposerPill().label, "Read-only");

  // Settings row opens Desktop Settings tab.
  pillBefore.rows.find((r: any) => r.id === "settings").run();
  assert.deepEqual(h.openedSettings, ["opencode-sandbox"]);

  // Open project & global sandbox.json rows route via ctx.links.open.
  pillBefore.rows.find((r: any) => r.id === "open-project").run();
  pillBefore.rows.find((r: any) => r.id === "open-global").run();
  assert.equal(h.openedLinks.length, 2);

  // Toggle via Command -> updates pill + titlebar without emitting a duplicate toast.
  const commands = h.getCommands();
  const toggleCmd = commands.find((c) => c.id === "toggle");
  const statusCmd = commands.find((c) => c.id === "status");
  assert.equal(toggleCmd.bind, "alt+s");
  toggleCmd.run();
  await new Promise((r) => setTimeout(r, 5));

  const pillAfter = h.getComposerPill();
  assert.equal(pillAfter.icon, "plugin:lockOpen");
  assert.equal(pillAfter.tone, "danger");
  assert.equal(pillAfter.label, "Sandbox off");
  assert.equal(pillAfter.rows.find((r: any) => r.id === "status").detail, "Disabled");
  assert.equal(h.getTitlebarItem().icon, "plugin:lockOpen");
  assert.equal(h.toasts.length, 0);

  // Open status dialog via Command and exercise Refresh, Enable, and Close buttons.
  const prevStatusCalls = h.getStatusCalls();
  statusCmd.run();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.dialogs.length, 1);
  assert.equal(h.getStatusCalls(), prevStatusCalls + 1);

  void h.dialogs[0].props.footer;
  const buttons = h.renderedComponents.filter((c) => typeof c.props?.onClick === "function");
  assert.equal(buttons.length, 4);
  buttons[0]!.props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getStatusCalls(), prevStatusCalls + 2);
  buttons[2]!.props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getTitlebarItem().icon, "plugin:lockClosed");
  buttons[3]!.props.onClick();
  assert.equal(h.getClosedDialogs(), 1);

  // SettingsPage renders switches, select, and PolicyListEditor (including port validation).
  const settingsPage = h.getSettingsPage();
  assert.equal(settingsPage.id, "opencode-sandbox");
  const settingsNode = settingsPage.render();
  assert.ok(settingsNode);
  assert.equal(
    h.renderedComponents.some((c) => c.props?.label === "Save settings changes to"),
    false,
  );
  const persistSelect = h.renderedComponents.find(
    (c) => c.props?.label === "Persist Allow always to",
  );
  assert.ok(persistSelect);
  assert.deepEqual(
    persistSelect.props.options.map((o: { value: string }) => o.value),
    ["session", "global"],
  );

  const netSwitch = h.renderedComponents.find(
    (c) => c.props?.label === "Enable network sandbox",
  );
  assert.ok(netSwitch);
  assert.equal(netSwitch.props.checked, true);
  netSwitch.props.onChange(false);
  await new Promise((r) => setTimeout(r, 5));

  const fsSwitch = h.renderedComponents.find(
    (c) => c.props?.label === "Enable filesystem sandbox",
  );
  assert.ok(fsSwitch);
  assert.equal(fsSwitch.props.checked, true);
  fsSwitch.props.onChange(false);
  await new Promise((r) => setTimeout(r, 5));

  const portInput = h.renderedComponents.find(
    (c) => c.props?.label === "Add Allowed ports",
  );
  assert.ok(portInput);
  portInput.props.onInput("99999");
  portInput.props.onSubmit("99999");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.ok(h.toasts.at(-1).description.includes("Invalid port"));

  cleanup();
  assert.equal(h.isUnsubscribed(), true);
});

test("gui plugin filters notify events, uses error icon, and surfaces RPC errors", async () => {
  const h = createGuiHarness({ directory: "/proj-a", throwOnToggle: true, throwOnStatus: true });
  await h.start();

  h.emitNotify({
    location: { directory: "/proj-b" },
    data: { variant: "warning", message: "ignore" },
  });
  assert.equal(h.toasts.length, 0);

  h.emitNotify({
    location: { directory: "/proj-a" },
    data: { variant: "error", title: "Sandbox", message: "Init failed" },
  });
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.equal(h.toasts.at(-1).icon, "circle-exclamation");
  assert.equal(h.toasts.at(-1).description, "Init failed");

  h.getTitlebarItem().run();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.ok(h.toasts.at(-1).description.includes("rpc offline"));

  h.getComposerPill().rows.find((r: any) => r.id === "status").run();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.ok(h.toasts.at(-1).description.includes("Failed to read sandbox status"));
});
