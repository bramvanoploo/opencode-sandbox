import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const Module = require("node:module");

function loadGuiPlugin() {
  const renderedComponents: Array<{ comp: unknown; props: Record<string, any> }> = [];
  const effectRuns: Array<() => void> = [];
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
          effectRuns.push(fn);
        },
        For(props: { each?: unknown[]; children: (item: unknown) => unknown }) {
          return (props.each ?? []).map(props.children);
        },
      };
    }
    if (request === "solid-js/web") {
      const createMockNode = (): any => {
        const node: Record<string, any> = {
          style: { setProperty: () => {}, removeProperty: () => {} },
          setAttribute: () => {},
          removeAttribute: () => {},
          addEventListener: () => {},
        };
        Object.defineProperty(node, "firstChild", { get: () => createMockNode() });
        Object.defineProperty(node, "nextSibling", { get: () => createMockNode() });
        return node;
      };
      return {
        template: () => () => createMockNode(),
        insert: (_parent: unknown, accessor: unknown) => {
          if (typeof accessor === "function") accessor();
        },
        createComponent: (comp: unknown, props: Record<string, any>) => {
          renderedComponents.push({ comp, props });
          const evalChildren = (val: unknown): void => {
            if (typeof val === "function") evalChildren(val());
            else if (Array.isArray(val)) val.forEach(evalChildren);
          };
          if (
            !(typeof comp === "function" && comp.name === "For") &&
            props &&
            typeof props === "object" &&
            "children" in props
          ) {
            evalChildren(props.children);
          }
          if (typeof comp === "function") {
            comp(props);
          }
          return { comp, props };
        },
        memo: (fn: () => unknown) => () => fn(),
        delegateEvents: () => {},
        addEventListener: () => {},
        setAttribute: () => {},
        effect: (fn: (prev: any) => any, init?: any) => fn(init ?? {}),
        style: () => {},
        setStyleProperty: () => {},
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
      effectRuns,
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
    projectConfigExists?: boolean;
    holdStatus?: boolean;
    failCreate?: boolean;
  } = {},
) {
  const { plugin, renderedComponents, effectRuns, tokens } = loadGuiPlugin();
  let enabled = opts.initialEnabled ?? true;
  let readOnly = false;
  let sessionGrantCount = opts.initialSessionGrants ?? 0;
  let persistAlwaysTo: "project" | "global" | "session" = "session";
  let sandboxUserShell = true;
  let showBubble = true;
  let showHeaderButton = true;
  let projectConfigExists = opts.projectConfigExists ?? true;
  let statusCalls = 0;
  const rpcCalls: Array<{ method: string; patch?: any; options?: any }> = [];
  let closedDialogs = 0;
  const toasts: any[] = [];
  const dialogs: any[] = [];
  const openedLinks: any[] = [];
  const launchedPaths: string[] = [];
  const copiedValues: string[] = [];
  const openedExternalUrls: string[] = [];
  const openedSettings: string[] = [];
  const additions = new Map<unknown, any[]>();
  const notifyListeners: Array<(ev: any) => void> = [];
  let unsubscribed = false;
  // holdStatus: status RPC calls park until releaseStatus(), so a test can
  // switch projects mid-flight and check the stale response is dropped.
  let statusHold: { promise: Promise<void>; release: () => void } | undefined;
  if (opts.holdStatus) {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    statusHold = { promise, release };
  }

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
    system: {
      copy: async (value: string) => {
        copiedValues.push(value);
      },
      openExternal: (url: string) => {
        openedExternalUrls.push(url);
      },
    },
    desktop: {
      launch: async (path: string) => {
        launchedPaths.push(path);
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
      Icon: (props: any) => props,
      IconButton: (props: any) => props,
      Tooltip: (props: any) => props,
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
        status: async (_input?: unknown, options?: unknown) => {
          rpcCalls.push({ method: "status", options });
          statusCalls++;
          if (opts.throwOnStatus) throw new Error("status unreachable");
          if (statusHold) await statusHold.promise;
          const directory = (options as { location?: { directory?: string } } | undefined)
            ?.location?.directory;
          const snapshot = {
            enabled,
            sandboxUserShell,
            enableAccessRequestTool: false,
            showBubble,
            showHeaderButton,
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
            projectPath: directory
              ? `${directory}/.opencode/sandbox.json`
              : "/proj-a/.opencode/sandbox.json",
            globalPath: "/home/user/.config/opencode/sandbox.json",
            projectConfigExists,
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
            logPath: "/home/user/.config/opencode/sandbox-audit.jsonl",
            logExists: true,
            settings: snapshot,
            globalSettings: snapshot,
            companions: [
              {
                id: "opencode-mcp-sandbox",
                packageName: "@bramvanoploo/opencode-mcp-sandbox",
                title: "opencode-mcp-sandbox",
                summary: "Sandbox MCP server processes.",
                recommendation: "Recommended for full coverage.",
                repoUrl: "https://github.com/bramvanoploo/opencode-mcp-sandbox",
                npmUrl: "https://www.npmjs.com/package/@bramvanoploo/opencode-mcp-sandbox",
                installed: true,
                active: true,
                pendingRestart: false,
                installedVersion: "0.8.1",
                latestVersion: "0.9.0",
                updateAvailable: true,
              },
              {
                id: "opencode-leak-guard",
                packageName: "@bramvanoploo/opencode-leak-guard",
                title: "opencode-leak-guard",
                summary: "Block secret leaks from websearch and fetch redirects.",
                recommendation: "Recommended for full coverage.",
                repoUrl: "https://github.com/bramvanoploo/opencode-leak-guard",
                npmUrl: "https://www.npmjs.com/package/@bramvanoploo/opencode-leak-guard",
                installed: false,
                active: false,
                pendingRestart: false,
                latestVersion: "0.5.0",
                updateAvailable: false,
              },
            ],
            selfUpdate: {
              id: "opencode-sandbox",
              packageName: "@bramvanoploo/opencode-sandbox",
              title: "opencode-sandbox",
              installedVersion: "0.8.2",
              latestVersion: "0.9.0",
              updateAvailable: true,
              checkedAt: Date.now(),
            },
          };
        },
        toggle: async (_input?: unknown, options?: unknown) => {
          rpcCalls.push({ method: "toggle", options });
          if (opts.throwOnToggle) throw new Error("rpc offline");
          enabled = !enabled;
          if (!enabled) readOnly = false;
          return {
            enabled,
            message: enabled ? "Sandbox enabled" : "Sandbox disabled",
          };
        },
        setReadOnly: async (input?: { readOnly?: boolean }, options?: unknown) => {
          rpcCalls.push({ method: "setReadOnly", options });
          readOnly = typeof input?.readOnly === "boolean" ? input.readOnly : !readOnly;
          return { readOnly, message: readOnly ? "Read-only on" : "Read-only off" };
        },
        resetSession: async (_input?: unknown, options?: unknown) => {
          rpcCalls.push({ method: "resetSession", options });
          const cleared = sessionGrantCount;
          sessionGrantCount = 0;
          return { cleared, message: `Cleared ${cleared}` };
        },
        clearLog: async (_input?: unknown, options?: unknown) => {
          rpcCalls.push({ method: "clearLog", options });
          return { ok: true, message: "Cleared sandbox audit log" };
        },
        updateSettings: async (patch: any, options?: unknown) => {
          rpcCalls.push({ method: "updateSettings", patch, options });
          if (typeof patch?.enabled === "boolean") enabled = patch.enabled;
          if (typeof patch?.sandboxUserShell === "boolean") sandboxUserShell = patch.sandboxUserShell;
          if (typeof patch?.showBubble === "boolean") showBubble = patch.showBubble;
          if (typeof patch?.showHeaderButton === "boolean") {
            showHeaderButton = patch.showHeaderButton;
          }
          if (patch?.persistAlwaysTo) persistAlwaysTo = patch.persistAlwaysTo;
          return { ok: true, message: "Saved" };
        },
        createProjectConfig: async (_input?: unknown, options?: unknown) => {
          rpcCalls.push({ method: "createProjectConfig", options });
          if (opts.failCreate) {
            return {
              path: "/proj-a/.opencode/sandbox.json",
              created: false,
              failed: true,
              message: "Failed to create project sandbox.json: read-only file system",
            };
          }
          const existed = projectConfigExists;
          projectConfigExists = true;
          return {
            path: "/proj-a/.opencode/sandbox.json",
            created: !existed,
            failed: false,
            message: existed
              ? "Project sandbox.json already exists."
              : "Created project sandbox.json.",
          };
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
    rpcCalls,
    openedLinks,
    launchedPaths,
    copiedValues,
    openedExternalUrls,
    openedSettings,
    getStatusCalls: () => statusCalls,
    getClosedDialogs: () => closedDialogs,
    isUnsubscribed: () => unsubscribed,
    setSessionDirectory: (directory: string) => {
      if (session) session.directory = directory;
    },
    rerunEffects: () => {
      for (const run of effectRuns) run();
    },
    releaseStatus: () => statusHold?.release(),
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

  // Project & global sandbox.json rows are not shown in the composer pill menu.
  assert.equal(pillBefore.rows.find((r: any) => r.id === "open-project"), undefined);
  assert.equal(pillBefore.rows.find((r: any) => r.id === "open-global"), undefined);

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
  assert.equal(pillAfter.label, "Sandbox (off)");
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
  const dialogButtons = h.renderedComponents.filter((c) => typeof c.props?.onClick === "function");
  const refreshBtn = dialogButtons.find((c) => c.props.children === "Refresh");
  const enableBtn = dialogButtons.find((c) => c.props.children === "Enable sandbox");
  const closeBtn = dialogButtons.find((c) => c.props.children === "Close");
  assert.ok(refreshBtn && enableBtn && closeBtn);
  refreshBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getStatusCalls(), prevStatusCalls + 2);
  enableBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getTitlebarItem().icon, "plugin:lockClosed");
  closeBtn.props.onClick();
  assert.equal(h.getClosedDialogs(), 1);

  // Open Activity Log tab directly via Command and exercise Clear log.
  const logCmd = commands.find((c) => c.id === "log");
  assert.ok(logCmd);
  logCmd.run();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.dialogs.length, 2);
  const clearLogBtn = h.renderedComponents.find((c) => c.props?.children === "Clear log");
  assert.ok(clearLogBtn);
  clearLogBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(h.rpcCalls.some((c) => c.method === "clearLog"));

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
  const logSearchInput = h.renderedComponents.find(
    (c) => c.props?.label === "Filter sandbox log",
  );
  assert.ok(logSearchInput);
  logSearchInput.props.onInput("denyWrite");
  logSearchInput.props.onInput("");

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

  // Expand Advanced network options to verify Allowed ports validation
  expandDrawer(
    h,
    "Advanced network options (ports, local servers & SSH)",
    () => settingsPage.render(),
  );

  const portInput = h.renderedComponents.find(
    (c) => c.props?.label === "Add Allowed ports",
  );
  assert.ok(portInput);
  portInput.props.onInput("99999");
  portInput.props.onSubmit("99999");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.toasts.at(-1).variant, "error");
  assert.ok(h.toasts.at(-1).description.includes("Invalid port"));

  // Links section at bottom of SettingsPage opens GitHub repo, Issue tracker, and npm package.
  const githubBtn = h.renderedComponents.find((c) => c.props?.children === "Open GitHub");
  const issuesBtn = h.renderedComponents.find((c) => c.props?.children === "Open Issues");
  const npmBtn = h.renderedComponents.find((c) => c.props?.children === "Open npm");
  assert.ok(githubBtn && issuesBtn && npmBtn);
  assert.equal(githubBtn.props.icon, "github");
  assert.equal(issuesBtn.props.icon, "circle-exclamation");
  assert.equal(npmBtn.props.icon, "cube");
  githubBtn.props.onClick();
  issuesBtn.props.onClick();
  npmBtn.props.onClick();
  assert.deepEqual(h.openedExternalUrls, [
    "https://github.com/bramvanoploo/opencode-sandbox",
    "https://github.com/bramvanoploo/opencode-sandbox/issues",
    "https://www.npmjs.com/package/@bramvanoploo/opencode-sandbox",
  ]);

  // Every RPC call routed to the mounted session's directory, never the
  // server's default (home-based) location.
  assert.ok(h.rpcCalls.length >= 5);
  for (const call of h.rpcCalls) {
    assert.deepEqual(call.options, { location: { directory: "/proj-a" } }, `method ${call.method}`);
  }

  cleanup();
  assert.equal(h.isUnsubscribed(), true);
});

test("gui plugin omits RPC location options when no session is mounted", async () => {
  const h = createGuiHarness({});
  await h.start();
  assert.ok(h.rpcCalls.length >= 1);
  for (const call of h.rpcCalls) {
    assert.equal(call.options?.location, undefined, `method ${call.method}`);
  }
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

test("gui plugin resets and refreshes status after switching projects", async () => {
  const h = createGuiHarness({
    directory: "/proj-a",
    projectConfigExists: true,
    holdStatus: true,
  });
  await h.start();

  // Switch to another project while the first status fetch is still in flight.
  h.setSessionDirectory("/proj-b");
  h.rerunEffects();
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(h.getComposerPill().label, "Sandbox (off)");

  // Let the in-flight responses land: the /proj-b reply is applied.
  h.releaseStatus();
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(h.getComposerPill().label, "Sandbox");
});

test("gui plugin shows bubble and header button by default and hides them when disabled", async () => {
  const h = createGuiHarness({ directory: "/proj-a", initialEnabled: true });
  await h.start();

  assert.ok(h.getComposerPill());
  assert.ok(h.getTitlebarItem());

  const settingsPage = h.getSettingsPage();
  settingsPage.render();

  const bubbleSwitch = h.renderedComponents.find(
    (c) => c.props?.label === "Show prompt bubble",
  );
  const headerSwitch = h.renderedComponents.find(
    (c) => c.props?.label === "Show header toggle button",
  );
  assert.ok(bubbleSwitch && headerSwitch);
  assert.equal(bubbleSwitch.props.checked, true);
  assert.equal(headerSwitch.props.checked, true);

  bubbleSwitch.props.onChange(false);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getComposerPill(), undefined);
  assert.ok(h.getTitlebarItem());

  headerSwitch.props.onChange(false);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.getComposerPill(), undefined);
  assert.equal(h.getTitlebarItem(), undefined);

  bubbleSwitch.props.onChange(true);
  await new Promise((r) => setTimeout(r, 5));
  headerSwitch.props.onChange(true);
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(h.getComposerPill());
  assert.ok(h.getTitlebarItem());
});

function expandDrawer(
  h: ReturnType<typeof createGuiHarness>,
  label: string,
  render: () => void = () => h.getSettingsPage().render(),
): void {
  const btn = h.renderedComponents.find((c) => c.props?.children === label);
  assert.ok(btn, `expected drawer toggle "${label}"`);
  btn.props.onClick();
  render();
}

test("gui plugin hides inactive settings when sandbox is disabled", async () => {
  const h = createGuiHarness({ directory: "/proj-a", initialEnabled: false });
  await h.start();

  h.getSettingsPage().render();

  expandDrawer(h, "Advanced configuration options");

  const findByLabel = (label: string) =>
    h.renderedComponents.find((c) => c.props?.label === label);

  // Controls that remain visible when sandbox is disabled
  for (const label of [
    "Enable sandbox",
    "Show prompt bubble",
    "Show header toggle button",
    "Load project sandbox.json",
  ]) {
    const comp = findByLabel(label);
    assert.ok(comp, `missing ${label}`);
    assert.equal(comp.props.disabled, false, `${label} should stay enabled`);
  }

  // Controls that do nothing when sandbox is disabled are hidden
  for (const label of [
    "Read-only mode",
    "Sandbox user shell",
    "Persist Allow always to",
    "Enable network sandbox",
    "Allow local port binding",
    "Allow all Unix sockets",
    "SSH proxy",
    "Allow SSH agent socket",
    "Enable filesystem sandbox",
    "Deny mandatory CWD dotfiles",
    "Enable sandbox_request_access tool",
    "Add Allowed domains",
    "Add Denied domains",
    "Add Allowed ports",
    "Add Allowed Unix sockets",
    "Add Allowed read paths",
    "Add Denied read paths",
    "Add Allowed write paths",
    "Add Denied write paths",
    "Add Ignored violations",
  ]) {
    assert.equal(findByLabel(label), undefined, `${label} should be hidden`);
  }

  assert.equal(h.renderedComponents.some((c) => c.props?.children === "Open project"), false);
  const openGlobalBtn = h.renderedComponents.find((c) => c.props?.children === "Open sandbox.json");
  assert.ok(openGlobalBtn);
  openGlobalBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(h.launchedPaths, ["/home/user/.config/opencode/sandbox.json"]);
});

test("gui plugin preserves draft on invalid PolicyListEditor save and updates on valid add/remove", async () => {
  const h = createGuiHarness({ directory: "/proj-a" });
  await h.start();

  h.getSettingsPage().render();
  expandDrawer(h, "Advanced network options (ports, local servers & SSH)");

  // PolicyListEditor keeps draft when validation fails (e.g. invalid port 99999).
  const portInput = h.renderedComponents.find(
    (c) => c.props?.label === "Add Allowed ports",
  );
  assert.ok(portInput);
  portInput.props.onInput("99999");
  await portInput.props.onSubmit();
  assert.equal(portInput.props.value, "99999");
  assert.ok(h.toasts.some((t) => t.variant === "error" && t.description.includes("Invalid port")));

  // Valid port saves and clears draft.
  portInput.props.onInput("443");
  portInput.props.onSubmit();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(portInput.props.value, "");
});

test("gui plugin splits multi-entry paste into one merged save", async () => {
  const h = createGuiHarness({ directory: "/proj-a" });
  await h.start();

  h.getSettingsPage().render();
  const domainInput = h.renderedComponents.find(
    (c) => c.props?.label === "Add Allowed domains",
  );
  assert.ok(domainInput);

  // Commas and newlines both split entries; "github.com" is already allowed, so it must not duplicate.
  domainInput.props.onInput("github.com, example.com\nfoo.org");
  domainInput.props.onSubmit();
  await new Promise((r) => setTimeout(r, 10));

  const saves = h.rpcCalls.filter((c) => c.method === "updateSettings" && c.patch?.allowedDomains);
  assert.equal(saves.length, 1, "multi-entry paste saves once");
  assert.deepEqual(saves[0].patch.allowedDomains, ["github.com", "example.com", "foo.org"]);
  assert.equal(domainInput.props.value, "", "draft clears after save");

  // Path lists split on newlines only, preserving commas in directory names.
  const readInput = h.renderedComponents.find(
    (c) => c.props?.label === "Add Allowed read paths",
  );
  assert.ok(readInput);
  readInput.props.onInput("/tmp/a,b\n/opt/data");
  readInput.props.onSubmit();
  await new Promise((r) => setTimeout(r, 10));

  const readSaves = h.rpcCalls.filter((c) => c.method === "updateSettings" && c.patch?.allowRead);
  assert.equal(readSaves.length, 1, "path paste saves once");
  assert.deepEqual(readSaves[0].patch.allowRead, [".", "/tmp/a,b", "/opt/data"]);
  assert.equal(readInput.props.value, "", "path draft clears after save");
});

test("gui plugin parses companions and selfUpdate from status payload and renders Security Suite actions", async () => {
  const h = createGuiHarness({ directory: "/proj-a" });
  await h.start();

  const page = h.getSettingsPage();
  page.render();

  // Compiled JSX can put text in arrays or in lazy memo accessors, so
  // flatten both the way the runtime would. Item renderers (For) take an
  // argument and are skipped, like the harness does.
  const textOf = (children: unknown): string => {
    if (Array.isArray(children)) return children.map(textOf).join("");
    if (typeof children === "function" && children.length === 0) {
      return textOf((children as () => unknown)());
    }
    return typeof children === "string" ? children : "";
  };
  const findText = (text: string) =>
    h.renderedComponents.some((c) => textOf(c.props?.children) === text);
  const findLabel = (label: string) =>
    h.renderedComponents.some((c) => c.props?.label === label);

  // Core redesigned sections render.
  assert.ok(findText("View rules"));
  assert.ok(findText("Open sandbox.json"));

  // The Suite card only renders when parseStatusResponse keeps companions;
  // its badge and per-companion rows prove those fields survived parsing.
  assert.ok(
    h.renderedComponents.some((c) => c.props?.title === "OpenCode Security Suite"),
    "suite card header",
  );
  assert.ok(findLabel("2/3 installed"), "suite badge counts installed companions");
  assert.ok(findLabel("Installed"));
  assert.ok(findLabel("Not installed"));
  assert.ok(findText("Update to v0.9.0"), "installed companion with update offers it");
  assert.ok(findText("Install opencode-leak-guard"), "missing companion offers install");

  // The card header's conditional actions are lazy memo wrappers the mock
  // runtime does not invoke; force them like the solid runtime would, then
  // check parseStatusResponse kept selfUpdate (it drives these buttons).
  const suiteCard = h.renderedComponents.find((c) => c.props?.title === "OpenCode Security Suite");
  const actions = (suiteCard?.props.actions ?? []) as unknown[];
  for (const action of actions) {
    if (typeof action === "function") action();
  }
  assert.ok(findText("Update Sandbox (v0.9.0)"), "selfUpdate drives the self-update button");
  assert.ok(findText("Update All"), "self update + one companion update show Update All");
  assert.ok(findText("Check Updates"));
});
