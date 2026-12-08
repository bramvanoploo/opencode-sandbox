import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ISandboxManager } from "@bramvanoploo/sandbox-runtime";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import { createSandboxPlugin } from "../src/plugin.js";

type AnyFn = (...args: any[]) => any;

function createMockManager(): {
  manager: ISandboxManager;
  state: {
    initialized: boolean;
    configs: any[];
    wraps: Array<{ command: string; shell?: string }>;
    cleanups: number;
    resets: number;
    askCallback?: (params: { host: string; port: number }) => Promise<boolean>;
  };
} {
  const state = {
    initialized: false,
    configs: [] as any[],
    wraps: [] as Array<{ command: string; shell?: string }>,
    cleanups: 0,
    resets: 0,
    askCallback: undefined as ((params: { host: string; port: number }) => Promise<boolean>) | undefined,
  };
  const manager = {
    initialize: async (
      cfg: any,
      askCallback?: (params: { host: string; port: number }) => Promise<boolean>,
    ) => {
      state.initialized = true;
      state.configs.push(cfg);
      state.askCallback = askCallback;
    },
    updateConfig: (cfg: any) => {
      state.configs.push(cfg);
    },
    wrapWithSandbox: async (command: string, shell?: string) => {
      state.wraps.push({ command, shell });
      return `SANDBOX(${command})`;
    },
    cleanupAfterCommand: () => {
      state.cleanups++;
    },
    reset: async () => {
      state.resets++;
      state.initialized = false;
    },
    getSocksProxyPort: () => undefined,
  } as unknown as ISandboxManager;
  return { manager, state };
}

function createHarness(
  cwd: string,
  options: {
    pluginOptions?: Record<string, unknown>;
    permissionHandler?: (
      req: any,
    ) =>
      | "once"
      | "always"
      | "reject"
      | "auto"
      | Promise<"once" | "always" | "reject" | "auto">;
    delayedReplyMs?: number;
    /** Simulate a reply that never arrives as a permission.replied event. */
    noReply?: boolean;
    platform?: NodeJS.Platform;
    createManager?: () => ISandboxManager;
    installPlugin?: (packageName: string) => Promise<void>;
    updatePlugin?: (packageName: string) => Promise<void>;
    fetchLatestVersion?: (packageName: string) => Promise<string | undefined>;
  } = {},
) {
  const { manager, state } = createMockManager();
  const toolHooks = new Map<string, AnyFn[]>();
  const shellHooks = new Map<string, AnyFn[]>();
  const registeredTools = new Map<string, any>();
  const registeredCommands = new Map<string, any>();
  const rpcHandlers = new Map<string, AnyFn>();
  const rpcEmits: Array<{ name: string; data: any }> = [];
  const syntheticMessages: Array<{ sessionID: string; text: string }> = [];
  const permissionRequests: any[] = [];
  const askedTokens: any[] = [];
  const listeners: Array<(event: any) => void> = [];
  let permCounter = 0;

  const pushEvent = (event: any) => {
    for (const listener of listeners) listener(event);
  };

  const ctx = {
    location: {
      directory: cwd,
      project: { id: "proj_1", directory: cwd, canonical: cwd },
    },
    options: options.pluginOptions ?? {},
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          const queue: any[] = [];
          let resolveNext: ((res: IteratorResult<any>) => void) | undefined;
          let done = false;

          const onEvent = (ev: any) => {
            if (done) return;
            if (resolveNext) {
              const r = resolveNext;
              resolveNext = undefined;
              r({ value: ev, done: false });
            } else {
              queue.push(ev);
            }
          };
          listeners.push(onEvent);
          signal?.addEventListener("abort", () => {
            done = true;
            if (resolveNext) {
              const r = resolveNext;
              resolveNext = undefined;
              r({ value: undefined, done: true });
            }
          });

          while (!done) {
            if (queue.length > 0) {
              yield queue.shift();
            } else {
              const next = await new Promise<IteratorResult<any>>((resolve) => {
                resolveNext = resolve;
              });
              if (next.done) return;
              yield next.value;
            }
          }
        },
      }),
    },
    rpc: {
      register: async (_def: any, handlers: Record<string, AnyFn>) => {
        for (const [k, v] of Object.entries(handlers)) rpcHandlers.set(k, v);
        return {
          dispose: async () => {},
          events: {
            emit: async (name: string, data: any) => {
              rpcEmits.push({ name, data });
            },
          },
        };
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          add: (tool: any) => registeredTools.set(tool.name, tool),
          update: () => {},
          remove: (id: string) => registeredTools.delete(id),
          list: () => [...registeredTools.values()],
          get: (id: string) => registeredTools.get(id),
          namespace: () => {},
        });
        return { dispose: async () => {} };
      },
      hook: async (name: string, cb: AnyFn) => {
        const list = toolHooks.get(name) ?? [];
        list.push(cb);
        toolHooks.set(name, list);
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          add: (cmd: any) => registeredCommands.set(cmd.name, cmd),
        });
        return { dispose: async () => {} };
      },
    },
    shell: {
      hook: async (name: string, cb: AnyFn) => {
        const list = shellHooks.get(name) ?? [];
        list.push(cb);
        shellHooks.set(name, list);
        return { dispose: async () => {} };
      },
    },
    session: {
      synthetic: async (input: { sessionID: string; text: string }) => {
        syntheticMessages.push(input);
      },
    },
    permission: {
      assert: async (req: any) => {
        permissionRequests.push(req);
        const decision = options.permissionHandler
          ? await options.permissionHandler(req)
          : "reject";
        if (decision === "auto") return;

        const permId = `per_${++permCounter}`;
        askedTokens.push(permId);
        pushEvent({
          type: "permission.asked",
          location: { directory: cwd },
          data: { id: permId, ...req },
        });
        if (options.noReply) {
          // Yield a macrotask so the plugin processes permission.asked before
          // we stop replying — mirrors the yield below the delayed branch.
          await new Promise((r) => setTimeout(r, 0));
          return;
        }
        if (options.delayedReplyMs) {
          setTimeout(() => {
            pushEvent({
              type: "permission.replied",
              location: { directory: cwd },
              data: { sessionID: req.sessionID, requestID: permId, reply: decision },
            });
          }, options.delayedReplyMs);
          if (decision === "reject") {
            throw new ToolError({ message: "Permission rejected by user." });
          }
          return;
        }
        // Yield a microtask so event loop subscriber receives permission.asked before replied.
        await new Promise((r) => setTimeout(r, 0));
        pushEvent({
          type: "permission.replied",
          location: { directory: cwd },
          data: { sessionID: req.sessionID, requestID: permId, reply: decision },
        });
        await new Promise((r) => setTimeout(r, 0));

        if (decision === "reject") {
          throw new ToolError({ message: "Permission rejected by user." });
        }
      },
    },
  };

  const plugin = createSandboxPlugin({
    createManager: options.createManager ?? (() => manager),
    platform: options.platform ?? "linux",
    nodeVersion: "24.0.0",
    ...(options.installPlugin ? { installPlugin: options.installPlugin } : {}),
    ...(options.updatePlugin ? { updatePlugin: options.updatePlugin } : {}),
    fetchLatestVersion: options.fetchLatestVersion ?? (async () => undefined),
  });

  return {
    state,
    registeredTools,
    registeredCommands,
    rpcHandlers,
    rpcEmits,
    syntheticMessages,
    permissionRequests,
    emitEvent: pushEvent,
    async start() {
      const cleanup = await plugin.setup(ctx as any);
      // Let background event loop subscribe.
      await new Promise((r) => setTimeout(r, 0));
      return cleanup as () => Promise<void>;
    },
    async runToolBefore(tool: string, input: any, id = "call_1", sessionID = "ses_1") {
      const event = {
        tool,
        input,
        id,
        sessionID,
        agent: "build",
        messageID: "msg_1",
        codemode: false,
      };
      for (const hook of toolHooks.get("execute.before") ?? []) {
        await hook(event);
      }
      return event;
    },
    async runToolAfter(
      tool: string,
      input: any,
      status: "completed" | "error" = "completed",
      opts: { id?: string; sessionID?: string; result?: any; error?: any } = {},
    ) {
      const event: any = {
        tool,
        input,
        id: opts.id ?? "call_1",
        sessionID: opts.sessionID ?? "ses_1",
        agent: "build",
        messageID: "msg_1",
        codemode: false,
        status,
        ...(status === "completed"
          ? { result: opts.result ?? { content: "ok" } }
          : { error: opts.error ?? new ToolError({ message: "boom" }) }),
      };
      for (const hook of toolHooks.get("execute.after") ?? []) {
        await hook(event);
      }
      return event;
    },
    async runShellBefore(command: string, shellCwd = cwd) {
      const event = {
        command,
        cwd: shellCwd,
        timeout: 10000,
        shell: "/bin/bash",
        env: {} as Record<string, string | undefined>,
      };
      for (const hook of shellHooks.get("create.before") ?? []) {
        await hook(event);
      }
      return event;
    },
  };
}

function setupTempEnv(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-plugin-"));
  const globalDir = join(root, "global");
  const projectDir = join(root, "project");
  mkdirSync(globalDir);
  mkdirSync(join(projectDir, ".opencode"), { recursive: true });
  const prevConfigDir = process.env.OPENCODE_CONFIG_DIR;
  const prevNoSandbox = process.env.OPENCODE_NO_SANDBOX;
  process.env.OPENCODE_CONFIG_DIR = globalDir;
  delete process.env.OPENCODE_NO_SANDBOX;

  t.after(() => {
    if (prevConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevConfigDir;
    if (prevNoSandbox === undefined) delete process.env.OPENCODE_NO_SANDBOX;
    else process.env.OPENCODE_NO_SANDBOX = prevNoSandbox;
    rmSync(root, { recursive: true, force: true });
  });

  return { root, globalDir, projectDir };
}

test("blocks denyRead and denyWrite without prompting, allows project files", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(join(projectDir, ".env"), "SECRET=1\n");
  writeFileSync(join(projectDir, "readme.md"), "# hi\n");

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  assert.equal(h.state.initialized, true);

  // Allowed read/write/edit inside project.
  await h.runToolBefore("read", { path: "readme.md" });
  await h.runToolBefore("write", { path: "out.txt", content: "hi" });
  await h.runToolBefore("edit", { path: "readme.md", oldString: "hi", newString: "bye" });
  assert.equal(h.permissionRequests.length, 0);

  // denyWrite blocks write & edit without prompting.
  await assert.rejects(() => h.runToolBefore("write", { path: ".env", content: "x" }), /denyWrite/);
  await assert.rejects(() => h.runToolBefore("edit", { path: ".env" }), /denyWrite/);
  await assert.rejects(() => h.runToolBefore("write", { path: "cert.pem", content: "x" }), /denyWrite/);
  await assert.rejects(() => h.runToolBefore("write", { path: ".opencode/sandbox.json", content: "{}" }), /denyWrite/);
  await assert.rejects(() => h.runToolBefore("edit", { path: "opencode.json" }), /denyWrite/);
  await assert.rejects(() => h.runToolBefore("write", { path: ".opencode/opencode.json", content: "{}" }), /denyWrite/);
  assert.equal(h.permissionRequests.length, 0);

  // denyRead blocks read and edit when configured inside project.
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { denyRead: [".env"] } }),
  );
  await assert.rejects(() => h.runToolBefore("read", { path: ".env" }), /denyRead/);
  await assert.rejects(() => h.runToolBefore("edit", { path: ".env" }), /denyRead/);
  assert.equal(h.permissionRequests.length, 0);
});

test("native permission prompt: reject blocks, once allows once, always persists to global sandbox.json", async (t) => {
  const { root, globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ persistAlwaysTo: "global", filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "outside.txt");
  writeFileSync(outsideFile, "outside");

  // 1. Reject blocks the read without persisting.
  let decision: "once" | "always" | "reject" = "reject";
  const h = createHarness(projectDir, { permissionHandler: () => decision });
  const cleanup = await h.start();
  t.after(cleanup);

  await assert.rejects(() => h.runToolBefore("read", { path: outsideFile }), /rejected/);
  assert.equal(h.permissionRequests.length, 1);
  assert.equal(h.permissionRequests[0].action, "sandbox_read");

  // 2. Once allows this call, but subsequent call prompts again.
  decision = "once";
  await h.runToolBefore("read", { path: outsideFile });
  assert.equal(h.permissionRequests.length, 2);

  // 3. Always persists to .opencode/sandbox.json and skips prompt on next call.
  decision = "always";
  await h.runToolBefore("read", { path: outsideFile });
  assert.equal(h.permissionRequests.length, 3);

  await h.runToolBefore("read", { path: outsideFile });
  assert.equal(h.permissionRequests.length, 3);

  const saved = JSON.parse(readFileSync(join(globalDir, "sandbox.json"), "utf8"));
  assert.ok(saved.filesystem.allowRead.includes(outsideFile));
});

test("shell domain prompting: once retains temporary domain until execute.after; always persists", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  let decision: "once" | "always" | "reject" = "once";
  const h = createHarness(projectDir, { permissionHandler: () => decision });
  const cleanup = await h.start();
  t.after(cleanup);

  // Denied domain fails without prompting.
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ persistAlwaysTo: "global", network: { deniedDomains: ["evil.example"] } }),
  );
  await assert.rejects(
    () => h.runToolBefore("shell", { command: "curl https://evil.example/data" }, "call_denied"),
    /deniedDomains/,
  );
  assert.equal(h.permissionRequests.length, 0);

  // Unlisted domain prompts; "once" adds to runtime config until execute.after releases it.
  await h.runToolBefore("shell", { command: "curl https://once.example/data" }, "call_once");
  assert.equal(h.permissionRequests.length, 1);
  assert.equal(h.permissionRequests[0].action, "sandbox_domain");
  assert.ok(h.state.configs.at(-1).network.allowedDomains.includes("once.example"));

  // Shell hook wraps command and sets NODE_USE_ENV_PROXY.
  const shellEv = await h.runShellBefore("curl https://once.example/data");
  assert.equal(shellEv.command, "SANDBOX(curl https://once.example/data)");
  assert.equal(shellEv.env.NODE_USE_ENV_PROXY, "1");

  // execute.after releases the temporary "once" domain and calls cleanupAfterCommand.
  await h.runToolAfter("shell", { command: "curl https://once.example/data" }, "completed", {
    id: "call_once",
  });
  assert.equal(h.state.cleanups, 1);
  assert.equal(h.state.configs.at(-1).network.allowedDomains.includes("once.example"), false);

  // "always" persists to global sandbox.json by default.
  decision = "always";
  await h.runToolBefore("bash", { command: "curl https://always.example/api" }, "call_always");
  const saved = JSON.parse(readFileSync(join(globalDir, "sandbox.json"), "utf8"));
  assert.ok(saved.network.allowedDomains.includes("always.example"));
});

test("sandboxUserShell: false skips wrapping non-tool shell invocations", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(join(globalDir, "sandbox.json"), JSON.stringify({ sandboxUserShell: false }));

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // Without an active `shell` tool call, command is not wrapped.
  const userShell = await h.runShellBefore("ls");
  assert.equal(userShell.command, "ls");

  // With an active `shell` tool call, command IS wrapped.
  await h.runToolBefore("shell", { command: "ls" }, "call_tool_shell");
  const toolShell = await h.runShellBefore("ls");
  assert.equal(toolShell.command, "SANDBOX(ls)");
  await h.runToolAfter("shell", { command: "ls" }, "completed", { id: "call_tool_shell" });
});

test("patch, glob, grep, list, and Operation not permitted error formatting", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: ["."] } }),
  );
  const outsideDir = join(root, "outside");
  mkdirSync(outsideDir);

  const h = createHarness(projectDir, { permissionHandler: () => "reject" });
  const cleanup = await h.start();
  t.after(cleanup);

  // glob/grep/list without path (defaults to cwd) are allowed; outside cwd prompts.
  await h.runToolBefore("glob", { pattern: "*.ts" });
  await assert.rejects(() => h.runToolBefore("grep", { pattern: "foo", path: outsideDir }));

  // patch blocks denyWrite paths (.env).
  await assert.rejects(
    () =>
      h.runToolBefore("patch", {
        patchText: "*** Begin Patch\n*** Update File: .env\n@@\n-a\n+b\n*** End Patch",
      }),
    /denyWrite/,
  );

  // execute.after annotates Operation not permitted errors.
  const afterEv = await h.runToolAfter("shell", { command: "touch /etc/x" }, "error", {
    error: new ToolError({ message: "Operation not permitted" }),
  });
  assert.ok(afterEv.error.message.includes("OS-level sandbox restriction"));
});

test("enableAccessRequestTool registers sandbox_status and sandbox_request_access", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ enableAccessRequestTool: true, filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "secret.txt");
  writeFileSync(outsideFile, "data");

  let decision: "once" | "always" | "reject" = "once";
  const h = createHarness(projectDir, { permissionHandler: () => decision });
  const cleanup = await h.start();
  t.after(cleanup);

  const statusTool = h.registeredTools.get("sandbox_status");
  const reqTool = h.registeredTools.get("sandbox_request_access");
  assert.ok(statusTool);
  assert.ok(reqTool);

  const toolCtx = {
    sessionID: "ses_1",
    messageID: "msg_1",
    agent: "build",
    id: "call_req",
    signal: new AbortController().signal,
    progress: async () => {},
  };

  const statusRes = await statusTool.execute({}, toolCtx);
  const parsedStatus = JSON.parse(statusRes.content);
  assert.equal(parsedStatus.enabled, true);

  // Hard denyWrite throws without prompting.
  await assert.rejects(
    () => reqTool.execute({ kind: "write", target: ".env", reason: "test" }, toolCtx),
    /explicitly denied/,
  );
  assert.equal(h.permissionRequests.length, 0);

  // Already allowed path does not prompt.
  const alreadyRes = await reqTool.execute(
    { kind: "read", target: "package.json", reason: "inspect" },
    toolCtx,
  );
  assert.ok(alreadyRes.content.includes("already allowed"));
  assert.equal(h.permissionRequests.length, 0);

  // Unlisted path prompts and "once" grants session access so subsequent read skips prompt.
  const grantedRes = await reqTool.execute(
    { kind: "read", target: outsideFile, reason: "need it" },
    toolCtx,
  );
  assert.ok(grantedRes.content.includes("Access approved"));
  assert.ok(grantedRes.content.includes("Scope: session"));
  assert.equal(h.permissionRequests.length, 1);

  await h.runToolBefore("read", { path: outsideFile });
  assert.equal(h.permissionRequests.length, 1);
});

test("commands and RPC control enable, disable, toggle, status, and allow", async (t) => {
  const { projectDir } = setupTempEnv(t);
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  await h.registeredCommands.get("sandbox")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  assert.ok(h.syntheticMessages.at(-1)!.text.includes("Sandbox Configuration"));

  await h.registeredCommands.get("sandbox-disable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  assert.equal(h.syntheticMessages.at(-1)!.text, "Sandbox disabled");
  assert.equal((await h.rpcHandlers.get("status")!({})).enabled, false);

  const toggled = await h.rpcHandlers.get("toggle")!({});
  assert.equal(toggled.enabled, true);

  await h.registeredCommands.get("sandbox-allow")!.execute({
    sessionID: "ses_1",
    prompt: { text: "domain api.custom.dev project" },
    delivery: "steer",
  });
  const saved = JSON.parse(readFileSync(join(projectDir, ".opencode", "sandbox.json"), "utf8"));
  assert.ok(saved.network.allowedDomains.includes("api.custom.dev"));
});

test("OPENCODE_NO_SANDBOX=1 starts disabled", async (t) => {
  const { projectDir } = setupTempEnv(t);
  process.env.OPENCODE_NO_SANDBOX = "1";

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  assert.equal(h.state.initialized, false);
  assert.equal((await h.rpcHandlers.get("status")!({})).enabled, false);
});

test("cd tool checks readPolicy, keeps defaultCwd config, and session.deleted cleans up", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  const outsideDir = join(root, "outside-cd");
  const subDir = join(projectDir, "sub");
  mkdirSync(join(outsideDir, ".opencode"), { recursive: true });
  mkdirSync(subDir, { recursive: true });
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: ["."], denyRead: [".env"] } }),
  );
  // Rogue sandbox.json in outsideDir must never be loaded even if cd enters it.
  writeFileSync(
    join(outsideDir, ".opencode", "sandbox.json"),
    JSON.stringify({ enabled: false }),
  );
  writeFileSync(join(outsideDir, "secret.txt"), "secret");
  writeFileSync(join(projectDir, ".env"), "SECRET=1");

  let decision: "once" | "always" | "reject" = "reject";
  const h = createHarness(projectDir, { permissionHandler: () => decision });
  const cleanup = await h.start();
  t.after(cleanup);

  // Moving to an outside directory prompts and rejects when denied.
  await assert.rejects(() => h.runToolBefore("cd", { path: outsideDir }), /rejected/);

  // Moving into an allowed project subdir works and resolves relative paths against subDir,
  // while still honoring projectRoot denyRead rules.
  await h.runToolBefore("cd", { path: "sub" });
  await h.runToolAfter("cd", { path: "sub" }, "completed", { result: { output: { cwd: subDir } } });
  await assert.rejects(() => h.runToolBefore("read", { path: "../.env" }), /denyRead/);

  // Even if an outside cd is approved "once", rogue .opencode/sandbox.json there is ignored
  // and files inside projectRoot remain governed by projectRoot config.
  decision = "once";
  await h.runToolBefore("cd", { path: outsideDir });
  await h.runToolAfter("cd", { path: outsideDir }, "completed", {
    result: { output: { cwd: outsideDir } },
  });
  decision = "reject";
  await assert.rejects(
    () => h.runToolBefore("write", { path: "newfile.txt", content: "x" }),
    /rejected/,
  );

  // session.deleted clears the session's cwd back to projectDir.
  h.emitEvent({
    type: "session.deleted",
    location: { directory: projectDir },
    data: { sessionID: "ses_1" },
  });
  await new Promise((r) => setTimeout(r, 10));
  await h.runToolBefore("write", { path: "inside.txt", content: "ok" });
});

test("shell custom cwd is checked and never shifts shared OS sandbox baseCwd", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  const outsideDir = join(root, "outside-shell");
  mkdirSync(outsideDir);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: ["."] } }),
  );

  let decision: "once" | "always" | "reject" = "reject";
  const h = createHarness(projectDir, { permissionHandler: () => decision });
  const cleanup = await h.start();
  t.after(cleanup);

  // Custom cwd outside allowRead prompts and blocks on reject.
  await assert.rejects(
    () => h.runToolBefore("shell", { command: "ls", cwd: outsideDir }, "call_cwd_deny"),
    /rejected/,
  );

  // When allowed + a once-domain runs in outsideDir, sandboxManager keeps projectDir as allowWrite.
  decision = "once";
  await h.runToolBefore(
    "shell",
    { command: "curl https://temp.example/api", cwd: outsideDir },
    "call_cwd_ok",
  );
  const latestCfg = h.state.configs.at(-1);
  assert.ok(latestCfg.filesystem.allowWrite.includes(projectDir));
  assert.equal(latestCfg.filesystem.allowWrite.includes(outsideDir), false);
  await h.runToolAfter("shell", { command: "curl https://temp.example/api" }, "completed", {
    id: "call_cwd_ok",
  });
});

test("delayed permission.replied after assert() resolves still persists Allow always", async (t) => {
  const { root, globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ persistAlwaysTo: "global", filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "delayed.txt");
  writeFileSync(outsideFile, "hi");

  const h = createHarness(projectDir, {
    permissionHandler: () => "always",
    delayedReplyMs: 20,
  });
  const cleanup = await h.start();
  t.after(cleanup);

  await h.runToolBefore("read", { path: outsideFile });
  const saved = JSON.parse(readFileSync(join(globalDir, "sandbox.json"), "utf8"));
  assert.ok(saved.filesystem.allowRead.includes(outsideFile));
});

test("unobserved permission reply downgrades to once and says so in the audit log", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  // Restrict allowWrite to the project so files under the tmp root still prompt.
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "never-replied.txt");
  writeFileSync(outsideFile, "hi");

  const h = createHarness(projectDir, { permissionHandler: () => "always", noReply: true });
  const cleanup = await h.start();
  t.after(cleanup);

  await h.runToolBefore("read", { path: outsideFile });
  const status = (await h.rpcHandlers.get("status")!()) as any;
  const entry = status.auditLog.find((e: any) => e.kind === "read");
  assert.ok(entry, "expected a read audit entry");
  assert.equal(entry.action, "once");
  assert.match(entry.detail, /not observed within 1s/);
});

test("sandboxUserShell: false distinguishes concurrent user shell from AI shell by command+cwd", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(join(globalDir, "sandbox.json"), JSON.stringify({ sandboxUserShell: false }));

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // AI shell call "npm test" is pending, while user runs a different command "ls".
  await h.runToolBefore("shell", { command: "npm test" }, "call_ai_1");
  const userEv = await h.runShellBefore("ls");
  assert.equal(userEv.command, "ls");

  const aiEv = await h.runShellBefore("npm test");
  assert.equal(aiEv.command, "SANDBOX(npm test)");
  await h.runToolAfter("shell", { command: "npm test" }, "completed", { id: "call_ai_1" });
});

test("parallel prompts to the same path serialize and reuse first always grant", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "parallel.txt");
  writeFileSync(outsideFile, "data");

  const h = createHarness(projectDir, {
    permissionHandler: async () => {
      await new Promise((r) => setTimeout(r, 15));
      return "always" as const;
    },
  });
  const cleanup = await h.start();
  t.after(cleanup);

  await Promise.all([
    h.runToolBefore("read", { path: outsideFile }, "call_p1"),
    h.runToolBefore("read", { path: outsideFile }, "call_p2"),
  ]);
  assert.equal(h.permissionRequests.length, 1);
});

test("persistAlwaysTo supports global and session scopes", async (t) => {
  const { root, globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ persistAlwaysTo: "global", filesystem: { allowWrite: ["."] } }),
  );
  const outsideA = join(root, "global-a.txt");
  const outsideB = join(root, "session-b.txt");
  writeFileSync(outsideA, "a");
  writeFileSync(outsideB, "b");

  const h = createHarness(projectDir, { permissionHandler: () => "always" });
  const cleanup = await h.start();
  t.after(cleanup);

  await h.runToolBefore("read", { path: outsideA });
  const globalSaved = JSON.parse(readFileSync(join(globalDir, "sandbox.json"), "utf8"));
  assert.ok(globalSaved.filesystem.allowRead.includes(outsideA));

  // Switch to session scope: approved in memory, not written to project or global files.
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ persistAlwaysTo: "session", filesystem: { allowWrite: ["."] } }),
  );
  await h.runToolBefore("read", { path: outsideB });
  await h.runToolBefore("read", { path: outsideB });
  assert.equal(h.permissionRequests.length, 2);
  const projectSaved = JSON.parse(readFileSync(join(projectDir, ".opencode", "sandbox.json"), "utf8"));
  assert.equal(projectSaved.filesystem.allowRead, undefined);
});

test("unsupported platform and initialization errors emit warnings/errors without crashing", async (t) => {
  const { projectDir } = setupTempEnv(t);

  const winHarness = createHarness(projectDir, { platform: "win32" });
  const cleanupWin = await winHarness.start();
  t.after(cleanupWin);
  assert.equal(winHarness.state.initialized, false);
  assert.ok(winHarness.rpcEmits.some((e) => e.name === "notify" && e.data.variant === "warning"));

  const failingHarness = createHarness(projectDir, {
    createManager: () =>
      ({
        initialize: async () => {
          throw new Error("ripgrep (rg) not found");
        },
        reset: async () => {},
      }) as unknown as ISandboxManager,
  });
  const cleanupFail = await failingHarness.start();
  t.after(cleanupFail);
  assert.equal(failingHarness.state.initialized, false);
  assert.ok(
    failingHarness.rpcEmits.some(
      (e) => e.name === "notify" && e.data.variant === "error" && e.data.message.includes("rg"),
    ),
  );
});

test("READ_TOOLS without explicit path enforce readPolicy on sessionCwd", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowRead: [], allowWrite: [] } }),
  );

  const h = createHarness(projectDir, { permissionHandler: () => "reject" });
  const cleanup = await h.start();
  t.after(cleanup);

  await assert.rejects(() => h.runToolBefore("glob", { pattern: "*.ts" }), /rejected/);
  await assert.rejects(() => h.runToolBefore("grep", { pattern: "foo" }), /rejected/);
  await assert.rejects(() => h.runToolBefore("list", {}), /rejected/);
});

test("symlinked defaultCwd matches events, handles shell({ cwd: '.' }), and non-local cd resets sessionCwd", async (t) => {
  const { root, globalDir, projectDir } = setupTempEnv(t);
  const linkDir = join(root, "project-link");
  symlinkSync(projectDir, linkDir);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ persistAlwaysTo: "global", filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "outside-sym.txt");
  writeFileSync(outsideFile, "x");

  const h = createHarness(linkDir, { permissionHandler: () => "always" });
  const cleanup = await h.start();
  t.after(cleanup);

  // shell({ cwd: "." }) does not spuriously prompt even when allowRead is not consulted for "."
  await h.runToolBefore("shell", { command: "ls", cwd: "." }, "call_sym_shell");
  assert.equal(h.permissionRequests.length, 0);

  // Event location using symlinked path still correlates "always" reply.
  await h.runToolBefore("read", { path: outsideFile });
  const saved = JSON.parse(readFileSync(join(globalDir, "sandbox.json"), "utf8"));
  assert.ok(saved.filesystem.allowRead.includes(outsideFile));

  // Remote cd output resets sessionCwd back to defaultCwd instead of creating bogus local path.
  await h.runToolAfter("cd", { path: "gpu:/work" }, "completed", {
    result: { output: { cwd: "gpu:/work", environment: "gpu" } },
  });
  await h.runToolBefore("write", { path: "local.txt", content: "ok" });
});

test("/sandbox-allow reports persistence failure when sandbox.json is malformed", async (t) => {
  const { projectDir } = setupTempEnv(t);
  const brokenConfig = join(projectDir, ".opencode", "sandbox.json");
  writeFileSync(brokenConfig, "{ broken json");

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  await h.registeredCommands.get("sandbox-allow")!.execute({
    sessionID: "ses_1",
    prompt: { text: "domain api.broken.dev project" },
    delivery: "steer",
  });

  const msg = h.syntheticMessages.at(-1)!.text;
  assert.ok(msg.includes("failed to save"));
  assert.ok(h.rpcEmits.some((e) => e.name === "notify" && e.data.variant === "warning"));
});

test("persistAlwaysTo: session omits OpenCode save patterns", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ persistAlwaysTo: "session", filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "session-only.txt");
  writeFileSync(outsideFile, "hi");

  const h = createHarness(projectDir, { permissionHandler: () => "always" });
  const cleanup = await h.start();
  t.after(cleanup);

  await h.runToolBefore("read", { path: outsideFile });
  assert.deepEqual(h.permissionRequests[0].save, []);
});

test("disabling sandbox aborts pending queued prompts without calling permission.assert", async (t) => {
  const { root, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: ["."] } }),
  );
  const fileA = join(root, "a.txt");
  const fileB = join(root, "b.txt");
  writeFileSync(fileA, "a");
  writeFileSync(fileB, "b");

  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((r) => {
    // Resolved inside permissionHandler for first request.
    setTimeout(r, 0);
  });
  let callCount = 0;
  const h = createHarness(projectDir, {
    permissionHandler: async () => {
      callCount++;
      if (callCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return "once" as const;
    },
  });
  const cleanup = await h.start();
  t.after(cleanup);

  const p1 = h.runToolBefore("read", { path: fileA }, "call_a");
  const p1Rejection = assert.rejects(() => p1, /cancelled/);
  await firstEntered;
  await new Promise((r) => setTimeout(r, 5));
  const p2 = h.runToolBefore("read", { path: fileB }, "call_b");
  const p2Rejection = assert.rejects(() => p2, /cancelled/);

  await h.registeredCommands.get("sandbox-disable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  releaseFirst();

  await Promise.all([p1Rejection, p2Rejection]);
  assert.equal(h.permissionRequests.length, 1);
});

test("user shell invocations block explicitly deniedDomains", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ network: { deniedDomains: ["blocked.example"] } }),
  );

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  await assert.rejects(
    () => h.runShellBefore("curl https://blocked.example/secret"),
    /deniedDomains/,
  );
});

test("commands handle disabled startup, /sandbox-on, and invalid /sandbox-allow usage", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  // enabled:false must come from the global layer: project configs can no
  // longer switch the sandbox off (see "project config cannot weaken").
  writeFileSync(join(globalDir, "sandbox.json"), JSON.stringify({ enabled: false }));
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({
      network: { allowedDomains: ["*"] },
      filesystem: { denyWrite: ["**/*.secret"], allowWrite: ["."] },
    }),
  );

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // Already disabled -> /sandbox-disable warns.
  await h.registeredCommands.get("sandbox-disable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  assert.ok(h.syntheticMessages.at(-1)!.text.includes("already disabled"));

  // /sandbox-enable enables sandbox and emits all-domains + linux glob warnings.
  await h.registeredCommands.get("sandbox-enable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  assert.equal(h.syntheticMessages.at(-1)!.text, "Sandbox enabled");
  assert.ok(h.rpcEmits.some((e) => e.name === "notify" && e.data.message.includes("all domains")));
  assert.ok(h.rpcEmits.some((e) => e.name === "notify" && e.data.message.includes("glob path patterns")));

  // /sandbox-enable when already enabled warns.
  await h.registeredCommands.get("sandbox-enable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  assert.ok(h.syntheticMessages.at(-1)!.text.includes("already enabled"));

  // Invalid /sandbox-allow args emit usage error.
  await h.registeredCommands.get("sandbox-allow")!.execute({
    sessionID: "ses_1",
    prompt: { text: "badkind" },
    delivery: "steer",
  });
  assert.ok(h.syntheticMessages.at(-1)!.text.startsWith("Usage: /sandbox-allow"));
});

test("malformed deny globs are warned about at enable time", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { denyWrite: ["src/[z-a]*.ts"], allowWrite: ["."] } }),
  );
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);
  assert.ok(
    h.rpcEmits.some(
      (e) =>
        e.name === "notify" &&
        e.data.variant === "warning" &&
        e.data.message.includes("src/[z-a]*.ts"),
    ),
  );
});

test("corrupted config files are surfaced as warnings at setup", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(join(globalDir, "sandbox.json"), "{ not json");
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);
  assert.ok(
    h.rpcEmits.some(
      (e) =>
        e.name === "notify" &&
        e.data.variant === "warning" &&
        e.data.message.includes("Could not parse"),
    ),
  );
});

test("sandbox_request_access validates inputs, aborted signal, and already-allowed targets", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({
      enableAccessRequestTool: true,
      network: { allowedDomains: ["api.allowed.test"] },
    }),
  );

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  const tool = h.registeredTools.get("sandbox_request_access")!;
  await assert.rejects(
    () => tool.execute({ kind: "domain", target: " ", reason: "need it" }, { sessionID: "s1", messageID: "m1" }),
    /must not be empty/,
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      tool.execute(
        { kind: "domain", target: "example.com", reason: "need it" },
        { sessionID: "s1", messageID: "m1", signal: ac.signal },
      ),
    /cancelled/,
  );

  const already = await tool.execute(
    { kind: "domain", target: "api.allowed.test", reason: "already allowed" },
    { sessionID: "s1", messageID: "m1" },
  );
  assert.ok(already.content.includes("Access already allowed"));
});

test("parallel once-domain shell calls refcount domains and foreign-directory events are ignored", async (t) => {
  const { projectDir } = setupTempEnv(t);
  const h = createHarness(projectDir, { permissionHandler: () => "once" });
  const cleanup = await h.start();
  t.after(cleanup);

  // Events for a different directory must be ignored.
  h.emitEvent({
    type: "permission.replied",
    location: { directory: "/some-other-project" },
    data: { requestID: "perm_other", reply: "always" },
  });

  await h.runToolBefore("bash", { command: "curl https://parallel.test/1" }, "c1");
  assert.ok(h.state.configs.at(-1).network.allowedDomains.includes("parallel.test"));
  await h.runToolAfter("bash", { command: "curl https://parallel.test/1" }, "completed", { id: "c1" });
  assert.ok(!h.state.configs.at(-1).network.allowedDomains.includes("parallel.test"));
});

test("concurrent enableSandbox and disableSandbox during slow initialize aborts cleanly", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(join(globalDir, "sandbox.json"), JSON.stringify({ enabled: false }));

  let releaseInit!: () => void;
  let resetCalls = 0;
  const h = createHarness(projectDir, {
    createManager: (() => ({
      initialize: () =>
        new Promise<void>((resolve) => {
          releaseInit = resolve;
        }),
      updateConfig: () => {},
      wrapWithSandbox: async (cmd: string) => cmd,
      cleanupAfterCommand: () => {},
      reset: async () => {
        resetCalls++;
        throw new Error("ignore reset failure");
      },
      getSocksProxyPort: () => undefined,
    })) as any,
  });

  const cleanup = await h.start();
  t.after(cleanup);

  const pEnable1 = h.rpcHandlers.get("toggle")!();
  const pEnable2 = h.rpcHandlers.get("toggle")!();
  await new Promise((r) => setTimeout(r, 5));

  const pDisable = h.registeredCommands.get("sandbox-disable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  releaseInit();

  const [res1, res2] = await Promise.all([pEnable1, pEnable2, pDisable]);
  assert.equal((res1 as { enabled: boolean }).enabled, false);
  assert.equal((res2 as { enabled: boolean }).enabled, false);
  assert.ok(resetCalls >= 1);
});

test("read-only mode, session reset, audit log, and settings RPC work end to end", async (t) => {
  const { root, globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: ["."] } }),
  );
  const outsideFile = join(root, "outside-once.txt");
  writeFileSync(outsideFile, "hi");

  const h = createHarness(projectDir, { permissionHandler: () => "once" });
  const cleanup = await h.start();
  t.after(cleanup);

  // Trigger a denied write (.env) and a session-scoped /sandbox-allow to populate audit log and session grants.
  await assert.rejects(() => h.runToolBefore("write", { path: ".env", content: "x" }), /denyWrite/);
  await h.runToolBefore("read", { path: outsideFile });
  await h.registeredCommands.get("sandbox-allow")!.execute({
    sessionID: "ses_1",
    prompt: { text: "domain once-session.test session" },
    delivery: "steer",
  });

  const statusBefore = (await h.rpcHandlers.get("status")!()) as any;
  assert.equal(statusBefore.readOnly, false);
  assert.equal(statusBefore.sessionGrantCount, 1);
  assert.equal(statusBefore.auditLog.length, 2);

  // /sandbox-readonly blocks writes inside project without prompting.
  await h.registeredCommands.get("sandbox-readonly")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  await assert.rejects(
    () => h.runToolBefore("write", { path: "src/app.ts", content: "x" }),
    /read-only mode/,
  );

  // /sandbox-reset clears session allowances.
  await h.registeredCommands.get("sandbox-reset")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  const statusAfterReset = (await h.rpcHandlers.get("status")!()) as any;
  assert.equal(statusAfterReset.sessionGrantCount, 0);

  // updateSettings persists persistAlwaysTo and sandboxUserShell. Safety-critical
  // keys redirect to the global config even when scope says "project".
  const saveRes = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    persistAlwaysTo: "global",
    sandboxUserShell: false,
  })) as { ok: boolean; message: string };
  assert.equal(saveRes.ok, true);
  assert.ok(saveRes.message.includes("global config"));
  const saved = JSON.parse(readFileSync(join(globalDir, "sandbox.json"), "utf8"));
  assert.equal(saved.persistAlwaysTo, "global");
  assert.equal(saved.sandboxUserShell, false);

  // loadProjectConfig is pinned global-only on load and ignoreViolations is
  // pruned from the project layer, so project-scope saves redirect to the
  // global config instead of silently doing nothing.
  const lpcRes = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    loadProjectConfig: false,
  })) as { ok: boolean; message: string };
  assert.equal(lpcRes.ok, true);
  assert.ok(lpcRes.message.includes("global config"));
  const ignoreRes = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    ignoreViolations: ["git: /usr/bin"],
  })) as { ok: boolean; message: string };
  assert.equal(ignoreRes.ok, true);
  assert.ok(ignoreRes.message.includes("global config"));
  const savedGlobal = JSON.parse(readFileSync(join(globalDir, "sandbox.json"), "utf8"));
  assert.equal(savedGlobal.loadProjectConfig, false);
  assert.deepEqual(savedGlobal.ignoreViolations, { git: ["/usr/bin"] });

  // setReadOnly while disabled refuses to enable read-only mode.
  await h.registeredCommands.get("sandbox-disable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  const roWhileDisabled = (await h.rpcHandlers.get("setReadOnly")!({ readOnly: true })) as {
    readOnly: boolean;
  };
  assert.equal(roWhileDisabled.readOnly, false);
});

test("updateSettings resetKeys and resetAll clear project overrides end to end", async (t) => {
  const { projectDir } = setupTempEnv(t);
  const projectConfigPath = join(projectDir, ".opencode", "sandbox.json");
  writeFileSync(
    projectConfigPath,
    JSON.stringify({
      showBubble: false,
      network: { allowedDomains: ["api.github.com"], disabled: true },
    }),
  );
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  const before = (await h.rpcHandlers.get("status")!()) as any;
  assert.ok(before.projectOverrideKeys.includes("showBubble"));
  assert.ok(before.projectOverrideKeys.includes("allowedDomains"));
  // network.disabled weakens containment: pruned from the override list.
  assert.equal(before.projectOverrideKeys.includes("disabled"), false);
  // projectRules exposes the project-owned policy lists for GUI editors.
  assert.deepEqual(before.projectRules.allowedDomains, ["api.github.com"]);
  assert.deepEqual(before.projectRules.allowRead, []);

  // resetKeys removes only the listed keys.
  const keysRes = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    resetKeys: ["showBubble"],
  })) as { ok: boolean; message: string };
  assert.equal(keysRes.ok, true);
  const afterKeys = JSON.parse(readFileSync(projectConfigPath, "utf8"));
  assert.equal("showBubble" in afterKeys, false);
  assert.deepEqual(afterKeys.network.allowedDomains, ["api.github.com"]);
  assert.equal(afterKeys.network.disabled, true);

  // resetAll removes every tracked override key but leaves untracked keys
  // (here the inert network.disabled, which the loader prunes anyway).
  const allRes = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    resetAll: true,
  })) as { ok: boolean; message: string };
  assert.equal(allRes.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(projectConfigPath, "utf8")), {
    network: { disabled: true },
  });

  const after = (await h.rpcHandlers.get("status")!()) as any;
  assert.deepEqual(after.projectOverrideKeys, []);
  assert.deepEqual(after.projectRules.allowedDomains, []);
});

test("allowedPorts enforces port filtering via askCallback and validates updateSettings", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({
      network: {
        allowedDomains: ["github.com"],
        allowedPorts: [443],
      },
    }),
  );

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  assert.ok(h.state.askCallback);
  assert.equal(await h.state.askCallback!({ host: "github.com", port: 443 }), true);
  assert.equal(await h.state.askCallback!({ host: "github.com", port: 8443 }), false);
  assert.equal(await h.state.askCallback!({ host: "evil.com", port: 443 }), false);

  const status = (await h.rpcHandlers.get("status")!()) as any;
  assert.deepEqual(status.settings.allowedPorts, [443]);
  assert.deepEqual(status.globalSettings.allowedPorts, []);
  assert.ok(status.auditLog.some((e: any) => e.target === "github.com:8443"));

  const badPort = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    allowedPorts: [70000],
  })) as { ok: boolean };
  assert.equal(badPort.ok, false);

  const goodPort = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    allowedPorts: [443, 3000],
  })) as { ok: boolean };
  assert.equal(goodPort.ok, true);

  const badIgnore = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    ignoreViolations: ["git"],
  })) as { ok: boolean; message: string };
  assert.equal(badIgnore.ok, false);
  assert.ok(badIgnore.message.includes("Invalid ignoreViolations"));

  const emptyIgnorePaths = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    ignoreViolations: ["git: "],
  })) as { ok: boolean; message: string };
  assert.equal(emptyIgnorePaths.ok, false);
  assert.ok(emptyIgnorePaths.message.includes("Invalid ignoreViolations"));

  const validIgnore = (await h.rpcHandlers.get("updateSettings")!({
    scope: "project",
    ignoreViolations: ["git: /tmp"],
  })) as { ok: boolean };
  assert.equal(validIgnore.ok, true);

  // /sandbox-log filters allowed/blocked/shell entries and clearLog clears the log.
  await h.registeredCommands.get("sandbox-log")!.execute({ sessionID: "s1", prompt: "blocked" });
  assert.ok(h.syntheticMessages.at(-1)?.text.includes("github.com:8443"));
  const cleared = (await h.rpcHandlers.get("clearLog")!()) as { ok: boolean };
  assert.equal(cleared.ok, true);
  const statusAfterClear = (await h.rpcHandlers.get("status")!()) as any;
  assert.equal(statusAfterClear.auditLog.length, 0);
});

test("enabling after enabled:false startup enforces hooks, read-only blocks write request_access, and updateSettings surfaces enable errors", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(globalDir, "sandbox.json"),
    JSON.stringify({ enabled: false, enableAccessRequestTool: true }),
  );

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // Enable dynamically despite enabled: false in sandbox.json.
  await h.registeredCommands.get("sandbox-enable")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  await assert.rejects(() => h.runToolBefore("write", { path: ".env", content: "x" }), /denyWrite/);
  const shellEv = await h.runShellBefore("echo hi");
  assert.equal(shellEv.command, "SANDBOX(echo hi)");

  // Read-only blocks sandbox_request_access for write without prompting.
  await h.registeredCommands.get("sandbox-readonly")!.execute({
    sessionID: "ses_1",
    prompt: { text: "" },
    delivery: "steer",
  });
  const tool = h.registeredTools.get("sandbox_request_access")!;
  await assert.rejects(
    () =>
      tool.execute(
        { kind: "write", target: "/tmp/out.txt", reason: "write" },
        { sessionID: "ses_1", messageID: "m1" },
      ),
    /read-only mode/,
  );

  // updateSettings({ enabled: true }) on unsupported platform returns ok: false.
  const { projectDir: winDir } = setupTempEnv(t);
  writeFileSync(join(winDir, ".opencode", "sandbox.json"), JSON.stringify({ enabled: false }));
  const hWin = createHarness(winDir, { platform: "win32" });
  const cleanupWin = await hWin.start();
  t.after(cleanupWin);
  const winRes = (await hWin.rpcHandlers.get("updateSettings")!({ enabled: true })) as {
    ok: boolean;
    message: string;
  };
  assert.equal(winRes.ok, false);
  assert.ok(winRes.message.includes("not supported"));
});

test("project config cannot disable the sandbox or weaken containment end to end", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(join(projectDir, ".env"), "SECRET=1\n");
  writeFileSync(join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({
      enabled: false,
      sandboxUserShell: false,
      network: { disabled: false, allowAllUnixSockets: true },
      filesystem: { disabled: true },
    }));

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // Sandbox still started even though the project config tried to disable it.
  assert.equal(h.state.initialized, true);
  assert.equal((await h.rpcHandlers.get("status")!({})).enabled, true);

  // Filesystem containment still active (project filesystem.disabled ignored).
  await assert.rejects(() => h.runToolBefore("write", { path: ".env", content: "x" }), /denyWrite/);

  // User shells still OS-wrapped (project sandboxUserShell:false ignored).
  const shellEv = await h.runShellBefore("echo hi");
  assert.equal(shellEv.command, "SANDBOX(echo hi)");

  // The ignored overrides are surfaced as a warning.
  assert.ok(
    h.rpcEmits.some(
      (e) => e.name === "notify" && e.data.message.includes("cannot weaken these protections"),
    ),
  );
});

test("webfetch: domain policy enforced, non-HTTP schemes blocked, once-grants released", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({
      network: { deniedDomains: ["evil.example"], allowedDomains: ["ok.example"] },
    }),
  );
  let decision: "once" | "always" | "reject" = "once";
  const h = createHarness(projectDir, { permissionHandler: () => decision });
  const cleanup = await h.start();
  t.after(cleanup);

  // Denied domain: blocked without prompting.
  await assert.rejects(
    () => h.runToolBefore("webfetch", { url: "https://evil.example/x" }, "call_deny"),
    /deniedDomains/,
  );
  assert.equal(h.permissionRequests.length, 0);

  // Allow-listed domain: passes silently.
  await h.runToolBefore("webfetch", { url: "https://ok.example/x" }, "call_allow");
  assert.equal(h.permissionRequests.length, 0);

  // Non-HTTP(S) schemes are blocked outright (file:// secret reads etc).
  await assert.rejects(
    () => h.runToolBefore("webfetch", { url: "file:///home/bram/.ssh/id_ed25519" }, "call_file"),
    /blocked/,
  );
  assert.equal(h.permissionRequests.length, 0);

  // Unlisted domain prompts sandbox_domain; "once" holds only until execute.after.
  await h.runToolBefore("webfetch", { url: "https://once.example/page" }, "call_once");
  assert.equal(h.permissionRequests.length, 1);
  assert.equal(h.permissionRequests[0].action, "sandbox_domain");
  assert.ok(h.state.configs.at(-1).network.allowedDomains.includes("once.example"));

  await h.runToolAfter("webfetch", { url: "https://once.example/page" }, "completed", {
    id: "call_once",
  });
  assert.equal(h.state.configs.at(-1).network.allowedDomains.includes("once.example"), false);
});

test("webfetch: allowedPorts parity and network.disabled opt-out", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ network: { allowedPorts: [8080], allowedDomains: ["ok.example"] } }),
  );
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // https (443) is not in allowedPorts: blocked even for an allow-listed domain.
  await assert.rejects(
    () => h.runToolBefore("webfetch", { url: "https://ok.example/x" }, "call_port1"),
    /allowedPorts/,
  );
  // An explicit allowed port passes without prompting.
  await h.runToolBefore("webfetch", { url: "http://ok.example:8080/x" }, "call_port2");
  assert.equal(h.permissionRequests.length, 0);

  // network.disabled (global layer — projects cannot set it): no policy at all.
  writeFileSync(join(globalDir, "sandbox.json"), JSON.stringify({ network: { disabled: true } }));
  await h.runToolBefore("webfetch", { url: "https://evil.example:9999/x" }, "call_port3");
  assert.equal(h.permissionRequests.length, 0);
});

test("batch: mixed shell and webfetch calls are both enforced and cleaned up", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(join(globalDir, "sandbox.json"), JSON.stringify({ sandboxUserShell: false }));
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ network: { deniedDomains: ["evil.example"], allowedDomains: ["ok.example"] } }),
  );
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // A poisoned webfetch fails the batch; the shell marker queued before it
  // must be dropped by the catch so the command does not stay pre-authorized.
  await assert.rejects(
    () =>
      h.runToolBefore(
        "batch",
        {
          tool_calls: [
            { tool: "shell", parameters: { command: "curl https://ok.example/x" } },
            { tool: "webfetch", parameters: { url: "https://evil.example/x" } },
          ],
        },
        "call_mix1",
      ),
    /deniedDomains/,
  );
  assert.equal(
    (await h.runShellBefore("curl https://ok.example/x")).command,
    "curl https://ok.example/x",
  );

  // A fully allowed mixed batch passes; the shell marker lives until the
  // batch after-hook releases it.
  await h.runToolBefore(
    "batch",
    {
      tool_calls: [
        { tool: "shell", parameters: { command: "curl https://ok.example/x" } },
        { tool: "webfetch", parameters: { url: "https://ok.example/x" } },
      ],
    },
    "call_mix2",
  );
  assert.equal(
    (await h.runShellBefore("curl https://ok.example/x")).command,
    "SANDBOX(curl https://ok.example/x)",
  );
  await h.runToolAfter("batch", {}, "completed", { id: "call_mix2" });
  assert.equal(
    (await h.runShellBefore("curl https://ok.example/x")).command,
    "curl https://ok.example/x",
  );
  assert.equal(h.permissionRequests.length, 0);
});

test("batch: nested shells release the runtime cleanup counter", async (t) => {
  const { projectDir } = setupTempEnv(t);
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // execute.after fires once for the whole batch, but every nested shell
  // already bumped the runtime's cleanup counter when shell.hook wrapped it:
  // release one per nested shell (shell/bash count, inert tools do not).
  const batchInput = {
    tool_calls: [
      { tool: "shell", parameters: { command: "ls" } },
      { tool: "bash", parameters: { command: "pwd" } },
      { tool: "todowrite", parameters: {} },
    ],
  };
  await h.runToolBefore("batch", batchInput, "call_cnt1");
  assert.equal(h.state.cleanups, 0);
  await h.runToolAfter("batch", batchInput, "completed", { id: "call_cnt1" });
  assert.equal(h.state.cleanups, 2);

  // A batch without nested shells releases nothing.
  const inertInput = { tool_calls: [{ tool: "todowrite", parameters: {} }] };
  await h.runToolBefore("batch", inertInput, "call_cnt2");
  await h.runToolAfter("batch", inertInput, "completed", { id: "call_cnt2" });
  assert.equal(h.state.cleanups, 2);
});

test("batch: nested calls cannot bypass sandbox policy", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(join(projectDir, "readme.md"), "# hi\n");
  writeFileSync(join(projectDir, ".secret"), "s\n");
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { denyRead: [".secret"] } }),
  );
  const h = createHarness(projectDir); // default permission handler rejects prompts
  const cleanup = await h.start();
  t.after(cleanup);

  // Nested write to a denyWrite path (.env) is blocked with no prompt.
  await assert.rejects(
    () => h.runToolBefore("batch", { tool_calls: [{ tool: "write", parameters: { path: ".env", content: "x" } }] }, "call_b1"),
    /denyWrite/,
  );
  // Nested edit and patch targets are checked too.
  await assert.rejects(
    () => h.runToolBefore("batch", { tool_calls: [{ tool: "edit", parameters: { filePath: "cert.pem" } }] }, "call_b2"),
    /denyWrite/,
  );
  await assert.rejects(
    () =>
      h.runToolBefore(
        "batch",
        { tool_calls: [{ tool: "patch", parameters: { patchText: "*** Begin Patch\n*** Update File: .env\n@@\n-a\n+b\n*** End Patch" } }] },
        "call_b3",
      ),
    /denyWrite/,
  );
  // Nested read of a denyRead path is blocked.
  await assert.rejects(
    () => h.runToolBefore("batch", { tool_calls: [{ tool: "read", parameters: { filePath: ".secret" } }] }, "call_b4"),
    /denyRead/,
  );
  // Nested webfetch to a denied domain is blocked.
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { denyRead: [".secret"] }, network: { deniedDomains: ["evil.example"] } }),
  );
  await assert.rejects(
    () => h.runToolBefore("batch", { tool_calls: [{ tool: "webfetch", parameters: { url: "https://evil.example/x" } }] }, "call_b5"),
    /deniedDomains/,
  );
  // Unrecognized nested tools (MCP-style names) are denied outright.
  await assert.rejects(
    () => h.runToolBefore("batch", { tool_calls: [{ tool: "filesystem-write", parameters: { path: "x" } }] }, "call_b6"),
    /cannot be verified/,
  );
  assert.equal(h.permissionRequests.length, 0);

  // Allowed nested calls pass without prompting.
  await h.runToolBefore(
    "batch",
    {
      tool_calls: [
        { tool: "read", parameters: { filePath: "readme.md" } },
        { tool: "write", parameters: { path: "out.txt", content: "hi" } },
        { tool: "todowrite", parameters: {} },
        { tool: "subagent", parameters: { prompt: "x" } },
      ],
    },
    "call_b7",
  );
  await h.runToolAfter("batch", {}, "completed", { id: "call_b7" });
  assert.equal(h.permissionRequests.length, 0);
});

test("batch: nested shell is OS-wrapped even with sandboxUserShell=false", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(join(globalDir, "sandbox.json"), JSON.stringify({ sandboxUserShell: false }));
  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // User shells stay unwrapped.
  assert.equal((await h.runShellBefore("whoami")).command, "whoami");

  // Batched shell pushes a tool-shell marker so it still gets wrapped.
  await h.runToolBefore(
    "batch",
    { tool_calls: [{ tool: "shell", parameters: { command: "curl https://github.com/x" } }] },
    "call_batch_shell",
  );
  const ev = await h.runShellBefore("curl https://github.com/x");
  assert.equal(ev.command, "SANDBOX(curl https://github.com/x)");

  // Batch after-hook releases queue markers and once-domain grants.
  await h.runToolAfter("batch", {}, "completed", { id: "call_batch_shell" });
  assert.equal((await h.runShellBefore("curl https://github.com/x")).command, "curl https://github.com/x");
});

test("createProjectConfig writes an empty project sandbox.json once and never overwrites", async (t) => {
  const { root } = setupTempEnv(t);
  const freshDir = join(root, "fresh-project");
  mkdirSync(freshDir); // No .opencode directory yet: creation has to make it.

  const h = createHarness(freshDir);
  const cleanup = await h.start();
  t.after(cleanup);

  const configPath = join(realpathSync(freshDir), ".opencode", "sandbox.json");

  // Missing file: status reports it absent, creation writes an empty config.
  assert.equal((await h.rpcHandlers.get("status")!({})).projectConfigExists, false);
  const first = (await h.rpcHandlers.get("createProjectConfig")!({})) as any;
  assert.equal(first.created, true);
  assert.equal(first.failed, false);
  assert.equal(first.path, configPath);
  assert.equal(readFileSync(configPath, "utf-8"), "{}\n");

  // An existing config is left untouched by a second creation attempt.
  writeFileSync(configPath, '{"enabled": true}\n');
  const second = (await h.rpcHandlers.get("createProjectConfig")!({})) as any;
  assert.equal(second.created, false);
  assert.equal(second.failed, false);
  assert.equal(second.path, configPath);
  assert.equal(readFileSync(configPath, "utf-8"), '{"enabled": true}\n');
  assert.equal((await h.rpcHandlers.get("status")!({})).projectConfigExists, true);
});

test("installCompanion RPC installs requested companion and emits notify", async (t) => {
  const { projectDir } = setupTempEnv(t);
  const installed: string[] = [];
  const h = createHarness(projectDir, {
    installPlugin: async (pkg) => {
      installed.push(pkg);
    },
  });
  const cleanup = await h.start();
  t.after(cleanup);

  const res = (await h.rpcHandlers.get("installCompanion")!({
    id: "opencode-mcp-sandbox",
  })) as { ok: boolean; message: string };
  assert.equal(res.ok, true);
  assert.deepEqual(installed, ["@bramvanoploo/opencode-mcp-sandbox"]);
  assert.ok(
    h.rpcEmits.some(
      (e) => e.name === "notify" && e.data?.variant === "info" && e.data?.message === res.message,
    ),
  );
});

test("checkUpdates and updatePlugin RPCs check versions, reject invalid ids, and serialize updates", async (t) => {
  const { projectDir } = setupTempEnv(t);
  let activeUpdates = 0;
  let maxConcurrentUpdates = 0;
  const updated: string[] = [];

  const h = createHarness(projectDir, {
    fetchLatestVersion: async (pkg) =>
      pkg === "@bramvanoploo/opencode-sandbox" ? "99.0.0" : undefined,
    updatePlugin: async (pkg) => {
      activeUpdates++;
      maxConcurrentUpdates = Math.max(maxConcurrentUpdates, activeUpdates);
      await new Promise((r) => setTimeout(r, 15));
      updated.push(pkg);
      activeUpdates--;
    },
  });
  const cleanup = await h.start();
  t.after(cleanup);

  const checkRes = (await h.rpcHandlers.get("checkUpdates")!({})) as {
    ok: boolean;
    updatesAvailable: number;
  };
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.updatesAvailable, 1);

  const invalidRes = (await h.rpcHandlers.get("updatePlugin")!({ id: "bad-id" })) as {
    ok: boolean;
    message: string;
  };
  assert.equal(invalidRes.ok, false);
  assert.match(invalidRes.message, /Invalid plugin id/);

  const [r1, r2] = (await Promise.all([
    h.rpcHandlers.get("updatePlugin")!({ id: "opencode-sandbox" }),
    h.rpcHandlers.get("updatePlugin")!({ id: "opencode-mcp-sandbox" }),
  ])) as Array<{ ok: boolean; message: string }>;
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(maxConcurrentUpdates, 1);
  assert.deepEqual(updated, [
    "@bramvanoploo/opencode-sandbox",
    "@bramvanoploo/opencode-mcp-sandbox",
  ]);
});

test("security hardening: webfetch fail-closed parsing, askCallback deniedDomains, and __proto__ ignoreViolations", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({
      network: {
        allowedDomains: ["evil.example", "ok.example"],
        deniedDomains: ["evil.example"],
        allowedPorts: [443],
      },
    }),
  );

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // Schemeless denied host and malformed URL must fail closed instead of bypassing webfetch checks.
  await assert.rejects(
    () => h.runToolBefore("webfetch", { url: "evil.example/secret" }, "call_wf_schemeless"),
    /deniedDomains/,
  );
  await assert.rejects(
    () => h.runToolBefore("webfetch", { url: "http://[" }, "call_wf_malformed"),
    /could not be parsed and was blocked/,
  );

  // askCallback enforces deniedDomains even if also listed in allowedDomains.
  assert.equal(await h.state.askCallback!({ host: "evil.example", port: 443 }), false);
  assert.equal(await h.state.askCallback!({ host: "ok.example", port: 443 }), true);

  // updateSettings rejects __proto__ in ignoreViolations.
  const protoIgnore = (await h.rpcHandlers.get("updateSettings")!({
    scope: "global",
    ignoreViolations: ["__proto__: /tmp"],
  })) as { ok: boolean; message: string };
  assert.equal(protoIgnore.ok, false);
  assert.ok(protoIgnore.message.includes("Invalid ignoreViolations"));
});

test("hooks and commands cover webfetch edge cases, file_path arg, batch cd, apply_patch, /sandbox-log clear, and 500-session LRU", async (t) => {
  const { projectDir } = setupTempEnv(t);
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ filesystem: { allowWrite: [projectDir] } }),
  );

  const h = createHarness(projectDir);
  const cleanup = await h.start();
  t.after(cleanup);

  // Non-http scheme and unparseable schemeless URL are blocked in webfetch.
  await assert.rejects(
    () => h.runToolBefore("webfetch", { url: "ftp://example.com/file" }, "call_wf_ftp"),
    /only http and https are allowed/,
  );
  await assert.rejects(
    () => h.runToolBefore("webfetch", { url: "not a valid host::///" }, "call_wf_bad"),
    /could not be parsed and was blocked/,
  );

  // file_path (snake_case) argument is recognized by read tools.
  const okFile = join(projectDir, "snake.txt");
  writeFileSync(okFile, "ok\n");
  await h.runToolBefore("read", { file_path: okFile }, "call_snake");

  // apply_patch enforces write path on targets.
  await assert.rejects(
    () =>
      h.runToolBefore(
        "apply_patch",
        { patchText: `*** Begin Patch\n*** Update File: ${join(projectDir, ".env")}\n*** End Patch` },
        "call_patch_deny",
      ),
    /denyWrite/,
  );

  // Batched cd to another directory is rejected.
  const subDir = join(projectDir, "sub");
  mkdirSync(subDir);
  await assert.rejects(
    () =>
      h.runToolBefore(
        "batch",
        { tool_calls: [{ tool: "cd", parameters: { path: subDir } }] },
        "call_batch_cd",
      ),
    /batched `cd` to another directory is not supported/,
  );

  // /sandbox includes audit lines; /sandbox-log clear clears entries.
  await h.registeredCommands.get("sandbox")!.execute({ sessionID: "ses_1", prompt: { text: "" } });
  assert.ok(h.syntheticMessages.some((p) => p.text.includes("Recent accesses:")));
  await h.registeredCommands
    .get("sandbox-log")!
    .execute({ sessionID: "ses_1", prompt: { text: "clear" } });
  assert.ok(h.syntheticMessages.at(-1)?.text.includes("Cleared sandbox activity log"));

  // sessionCwds evicts oldest entry after 500 sessions.
  for (let i = 0; i <= 502; i++) {
    await h.runToolAfter("cd", { path: subDir }, "completed", {
      id: `call_cd_${i}`,
      sessionID: `sess_${i}`,
      result: { output: { cwd: subDir, environment: "local" } },
    });
  }
});

test("permissions and RPC lifecycle cover early replies, refcounted once-domains, not-asked fallback, and error paths", async (t) => {
  const { projectDir, globalDir } = setupTempEnv(t);
  const outsideFile = "/var/tmp/opencode-sandbox-outside-write.txt";

  let failUpdateConfig = false;
  let replyEarly = false;

  const { manager: baseManager } = createMockManager();
  const customManager = {
    ...baseManager,
    updateConfig: (cfg: any) => {
      if (failUpdateConfig) throw new Error("updateConfig boom");
      return baseManager.updateConfig(cfg);
    },
  } as unknown as ISandboxManager;

  const h = createHarness(projectDir, {
    createManager: () => customManager,
    permissionHandler: async (req) => {
      if (req.metadata?.kind === "write") {
        // Emit permission.replied before assert() returns to exercise replyByToken caching.
        replyEarly = true;
        h.emitEvent({
          type: "permission.replied",
          location: { directory: projectDir },
          data: {
            sessionID: req.sessionID,
            requestID: "perm_early",
            reply: "once",
          },
        });
        return "auto";
      }
      if (req.metadata?.kind === "domain" && req.metadata?.target === "notasked.example") {
        // Resolve assert() without emitting permission.asked -> "not-asked" fallback.
        return "auto";
      }
      return "once";
    },
  });

  const cleanup = await h.start();
  t.after(cleanup);

  // Prompted write path.
  await h.runToolBefore("write", { path: outsideFile }, "call_write_prompt");
  assert.equal(replyEarly, true);

  // Domain without permission.asked falls back to "not-asked" -> once.
  await h.runToolBefore("webfetch", { url: "https://notasked.example/api" }, "call_notasked");

  // Concurrent calls retaining the same once-domain exercise refcount > 0 on first release.
  await h.runToolBefore("webfetch", { url: "https://shared.example/1" }, "call_shared_1");
  await h.runToolBefore("webfetch", { url: "https://shared.example/2" }, "call_shared_2");
  await h.runToolAfter("webfetch", {}, "completed", { id: "call_shared_1" });
  await h.runToolAfter("webfetch", {}, "completed", { id: "call_shared_2" });

  // resetSession RPC.
  const resetRes = (await h.rpcHandlers.get("resetSession")!({})) as { message: string };
  assert.ok(resetRes.message.includes("Cleared"));

  // updateSettings toggling enabled false -> true and catching updateConfig errors.
  failUpdateConfig = true;
  const disableRes = (await h.rpcHandlers.get("updateSettings")!({
    scope: "global",
    enabled: false,
  })) as { ok: boolean };
  assert.equal(disableRes.ok, true);
  failUpdateConfig = false;

  const enableRes = (await h.rpcHandlers.get("updateSettings")!({
    scope: "global",
    enabled: true,
  })) as { ok: boolean };
  assert.equal(enableRes.ok, true);

  // createProjectConfig fails cleanly if .opencode is read-only (EACCES).
  const { chmodSync } = await import("node:fs");
  const opencodeDir = join(projectDir, ".opencode");
  rmSync(join(opencodeDir, "sandbox.json"), { recursive: true, force: true });
  chmodSync(opencodeDir, 0o500);
  try {
    const createFail = (await h.rpcHandlers.get("createProjectConfig")!({})) as {
      created: boolean;
      failed: boolean;
    };
    assert.equal(createFail.created, false);
    assert.equal(createFail.failed, true);
  } finally {
    chmodSync(opencodeDir, 0o700);
  }

  // updateSettings fails cleanly if global config path is a file.
  rmSync(globalDir, { recursive: true, force: true });
  writeFileSync(globalDir, "not a directory\n");
  const saveFail = (await h.rpcHandlers.get("updateSettings")!({
    scope: "global",
    showBubble: false,
  })) as { ok: boolean; message: string };
  assert.equal(saveFail.ok, false);
  assert.ok(saveFail.message.includes("Failed to save settings"));
});

test("audit-fixed edge cases: cd undefined result, non-array ignoreViolations, reject reply, colliding shell, and batch error cleanup", async (t) => {
  const { globalDir, projectDir } = setupTempEnv(t);
  writeFileSync(
    join(globalDir, "sandbox.json"),
    JSON.stringify({
      sandboxUserShell: false,
      enableAccessRequestTool: true,
      ignoreViolations: { git: "/tmp" },
      network: { allowedPorts: [443], deniedDomains: ["blocked.example"] },
    }),
  );

  const h = createHarness(projectDir, {
    permissionHandler: (_req) => "reject",
  });
  const cleanup = await h.start();
  t.after(cleanup);

  // status RPC does not crash when ignoreViolations has a non-array value.
  const status = (await h.rpcHandlers.get("status")!({})) as {
    settings: { ignoreViolations: string[] };
  };
  assert.deepEqual(status.settings.ignoreViolations, ["git: /tmp"]);

  // cd execute.after with undefined result does not throw.
  await h.runToolAfter("cd", { path: "." }, "completed", { id: "call_cd_undef" });

  // colliding user shell while AI shell is in flight still wraps the AI shell.
  await h.runToolBefore("shell", { command: "echo collide" }, "call_collide");
  const firstEv = await h.runShellBefore("echo collide");
  const secondEv = await h.runShellBefore("echo collide");
  assert.equal(firstEv.command, "SANDBOX(echo collide)");
  assert.equal(secondEv.command, "SANDBOX(echo collide)");
  await h.runToolAfter("shell", { command: "echo collide" }, "completed", { id: "call_collide" });
  const afterEv = await h.runShellBefore("echo collide");
  assert.equal(afterEv.command, "echo collide");

  // shell with allowedPorts rejects non-allowed port before prompting.
  await assert.rejects(
    () => h.runToolBefore("shell", { command: "curl http://unlisted.example:8080" }, "call_port"),
    /allowedPorts/,
  );

  // batch execute.after on error only cleans up shells that actually wrapped.
  const cleanupsBefore = h.state.cleanups;
  await h.runToolBefore(
    "batch",
    {
      tool_calls: [
        { tool: "shell", parameters: { command: "echo one" } },
        { tool: "shell", parameters: { command: "echo two" } },
      ],
    },
    "call_batch_err",
  );
  await h.runShellBefore("echo one");
  await h.runToolAfter("batch", {}, "error", { id: "call_batch_err" });
  assert.equal(h.state.cleanups - cleanupsBefore, 1);

  // requestAccess normalizes domain and audits explicit deny.
  const requestAccess = h.registeredTools.get("sandbox_request_access")!;
  await assert.rejects(
    () =>
      requestAccess.execute(
        { kind: "domain", target: "BLOCKED.EXAMPLE.", reason: "test" },
        { sessionID: "ses_1", callID: "call_req_deny" },
      ),
    /explicitly denied/,
  );
  const statusAfterDeny = (await h.rpcHandlers.get("status")!({})) as {
    auditLog: Array<{ kind: string; target: string; action: string }>;
  };
  assert.ok(
    statusAfterDeny.auditLog.some(
      (e) => e.kind === "domain" && e.target === "blocked.example" && e.action === "denied",
    ),
  );
});
