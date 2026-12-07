import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { createSandboxManager } from "@bramvanoploo/sandbox-runtime";
import { DEFAULT_CONFIG } from "../src/config.js";
import {
  formatSandboxConfiguration,
  formatSandboxStatus,
  getAllDomainsWarning,
  getLinuxUnenforcedGlobsWarning,
} from "../src/format.js";
import {
  buildRuntimeConfig,
  clearSessionAllowances,
  initializeSandbox,
  resolveAllowances,
  supportsNodeEnvProxy,
  supportsSandboxPlatform,
  wrapShellCommand,
} from "../src/sandbox-runtime.js";

test("initializeSandbox forwards explicit platform to buildRuntimeConfig", async () => {
  let captured: any;
  const fakeManager = {
    initialize: async (cfg: any) => {
      captured = cfg;
    },
  } as any;
  await initializeSandbox(fakeManager, {
    config: DEFAULT_CONFIG,
    baseCwd: "/workspace",
    platform: "darwin",
  });
  assert.equal(
    captured.filesystem.allowRead.some((p: string) => p.includes("vendor/seccomp")),
    false,
  );
});

const execFileAsync = promisify(execFile);

test("buildRuntimeConfig separates network disabled and propagates allowWrite to allowRead", () => {
  const cfg = buildRuntimeConfig({
    config: {
      ...DEFAULT_CONFIG,
      network: {
        ...DEFAULT_CONFIG.network,
        disabled: true,
        allowedDomains: ["example.com"],
        deniedDomains: ["bad.com"],
      },
      filesystem: {
        denyRead: ["/Users"],
        allowRead: ["."],
        allowWrite: ["/tmp"],
        denyWrite: [".env"],
      },
    },
    allowances: { domains: ["extra.com"], readPaths: ["/opt/r"], writePaths: ["/opt/w"] },
    platform: "linux",
    baseCwd: "/workspace",
    extraDomains: ["once.example.com"],
  });

  // Disabled network omits allowedDomains so runtime disables proxy/--unshare-net.
  assert.equal((cfg.network as Record<string, unknown>).allowedDomains, undefined);
  assert.deepEqual(cfg.network?.deniedDomains, ["bad.com"]);
  assert.ok(cfg.filesystem?.allowRead?.includes("/tmp"));
  assert.ok(cfg.filesystem?.allowRead?.includes("/opt/w"));
  assert.ok(cfg.filesystem?.allowRead?.includes("/opt/r"));
  assert.ok(cfg.filesystem?.allowWrite?.includes("/opt/w"));
});

test("buildRuntimeConfig defaults enableWeakerNetworkIsolation to false (strong isolation)", () => {
  const allowances = { domains: [], readPaths: [], writePaths: [] };
  const cfg = buildRuntimeConfig({
    config: DEFAULT_CONFIG,
    allowances,
    platform: "linux",
    baseCwd: "/workspace",
    extraDomains: [],
  });
  assert.equal(cfg.enableWeakerNetworkIsolation, false);

  const optedIn = buildRuntimeConfig({
    config: { ...DEFAULT_CONFIG, enableWeakerNetworkIsolation: true },
    allowances,
    platform: "linux",
    baseCwd: "/workspace",
    extraDomains: [],
  });
  assert.equal(optedIn.enableWeakerNetworkIsolation, true);
});

test("resolveAllowances merges config, session allowances, and once domains", () => {
  const effective = resolveAllowances(
    {
      ...DEFAULT_CONFIG,
      network: { allowedDomains: ["a.com"], deniedDomains: [] },
      filesystem: { allowRead: ["."], allowWrite: ["/tmp"], denyRead: [], denyWrite: [] },
    },
    { domains: ["b.com"], readPaths: ["/r"], writePaths: ["/w"] },
    ["c.com"],
  );

  assert.deepEqual(effective.domains, ["a.com", "b.com", "c.com"]);
  assert.deepEqual(effective.writePaths, ["/tmp", "/w"]);
  assert.deepEqual(effective.readPaths, [".", "/r", "/tmp", "/w"]);
});

test("clearSessionAllowances empties arrays in place", () => {
  const allowances = { domains: ["a.com"], readPaths: ["/r"], writePaths: ["/w"] };
  clearSessionAllowances(allowances);
  assert.deepEqual(allowances, { domains: [], readPaths: [], writePaths: [] });
});

test("supportsNodeEnvProxy and supportsSandboxPlatform match expected versions and OSes", () => {
  assert.equal(supportsNodeEnvProxy("22.21.0"), true);
  assert.equal(supportsNodeEnvProxy("22.20.0"), false);
  assert.equal(supportsNodeEnvProxy("24.0.0"), true);
  assert.equal(supportsSandboxPlatform("linux"), true);
  assert.equal(supportsSandboxPlatform("darwin"), true);
  assert.equal(supportsSandboxPlatform("win32"), false);
});

test("warnings and formatting helpers reflect config state", () => {
  assert.ok(
    getAllDomainsWarning({
      ...DEFAULT_CONFIG,
      network: { allowedDomains: ["*"], deniedDomains: [] },
    }),
  );
  assert.equal(
    getAllDomainsWarning({
      ...DEFAULT_CONFIG,
      network: { disabled: true, allowedDomains: ["*"], deniedDomains: [] },
    }),
    undefined,
  );
  assert.ok(
    getLinuxUnenforcedGlobsWarning(
      {
        ...DEFAULT_CONFIG,
        filesystem: {
          denyRead: [],
          ...DEFAULT_CONFIG.filesystem,
          allowWrite: [".", "build/*.log"],
          denyWrite: [".env", "*.secret"],
        },
      },
      "linux",
    )?.includes("build/*.log"),
  );
  // Stock installs warn too: the built-in denyWrite globs are unenforced on
  // Linux and must not be hidden.
  const stockWarning = getLinuxUnenforcedGlobsWarning(DEFAULT_CONFIG, "linux");
  assert.ok(stockWarning?.includes(".env.*"));
  assert.ok(stockWarning?.includes("*.pem"));
  assert.ok(stockWarning?.includes("*.key"));
  assert.equal(formatSandboxStatus(DEFAULT_CONFIG, false), "Sandbox: disabled");
  assert.ok(formatSandboxStatus(DEFAULT_CONFIG, true).startsWith("Sandbox: "));

  const details = formatSandboxConfiguration(
    DEFAULT_CONFIG,
    { globalPath: "/g/sandbox.json", projectPath: "/p/.opencode/sandbox.json" },
    { domains: ["session.dev"], readPaths: [], writePaths: [] },
    true,
  );
  assert.ok(details.includes("Session allowed: session.dev"));
});

test("real @bramvanoploo/sandbox-runtime enforces write restrictions on Linux", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux bubblewrap test");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-rt-"));
  const allowedDir = join(root, "allowed");
  const blockedDir = join(root, "blocked");
  mkdirSync(allowedDir);
  mkdirSync(blockedDir);

  const manager = createSandboxManager();
  try {
    await initializeSandbox(manager, {
      config: {
        ...DEFAULT_CONFIG,
        network: { disabled: true, allowedDomains: [], deniedDomains: [] },
        filesystem: {
          denyRead: [],
          allowRead: ["/"],
          allowWrite: [allowedDir],
          denyWrite: [join(allowedDir, ".env")],
        },
      },
      baseCwd: allowedDir,
    });
  } catch (err) {
    t.skip(`Sandbox runtime unavailable in this environment: ${err}`);
    rmSync(root, { recursive: true, force: true });
    return;
  }

  t.after(async () => {
    await manager.reset();
    rmSync(root, { recursive: true, force: true });
  });

  const okCmd = await wrapShellCommand(manager, `echo ok > ${join(allowedDir, "ok.txt")}`, allowedDir, "/bin/sh", false);
  await execFileAsync("/bin/sh", ["-c", okCmd], { cwd: allowedDir });
  manager.cleanupAfterCommand();
  assert.equal(readFileSync(join(allowedDir, "ok.txt"), "utf8").trim(), "ok");

  const blockedCmd = await wrapShellCommand(
    manager,
    `echo nope > ${join(blockedDir, "nope.txt")}`,
    allowedDir,
    "/bin/sh",
    false,
  );
  await assert.rejects(() => execFileAsync("/bin/sh", ["-c", blockedCmd], { cwd: allowedDir }));
  manager.cleanupAfterCommand();
  assert.equal(existsSync(join(blockedDir, "nope.txt")), false);

  // Write to .env inside allowedDir is denied by denyWrite (when .env exists).
  writeFileSync(join(allowedDir, ".env"), "SECRET=1\n");
  const envCmd = await wrapShellCommand(
    manager,
    `echo HACK > ${join(allowedDir, ".env")}`,
    allowedDir,
    "/bin/sh",
    false,
  );
  await assert.rejects(() => execFileAsync("/bin/sh", ["-c", envCmd], { cwd: allowedDir }));
  manager.cleanupAfterCommand();
  assert.equal(readFileSync(join(allowedDir, ".env"), "utf8"), "SECRET=1\n");
});

test("buildRuntimeConfig resolves SSH agent socket when valid and wrapShellCommand rejects missing cwd", async () => {
  const net = await import("node:net");
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-ssh-"));
  const sockPath = join(root, "agent.sock");
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  const prevSock = process.env.SSH_AUTH_SOCK;
  try {
    process.env.SSH_AUTH_SOCK = sockPath;
    const cfg = buildRuntimeConfig({
      config: {
        ...DEFAULT_CONFIG,
        network: {
          allowedDomains: [],
          deniedDomains: [],
          allowSSHAgentSocket: true,
        },
      },
      allowances: { domains: [], readPaths: [], writePaths: [] },
      platform: "linux",
      baseCwd: root,
    });
    assert.ok(cfg.network.allowUnixSockets?.includes(sockPath));

    // Missing socket path is ignored without throwing.
    process.env.SSH_AUTH_SOCK = join(root, "missing.sock");
    const cfgMissing = buildRuntimeConfig({
      config: {
        ...DEFAULT_CONFIG,
        network: {
          allowedDomains: [],
          deniedDomains: [],
          allowSSHAgentSocket: true,
        },
      },
      allowances: { domains: [], readPaths: [], writePaths: [] },
      platform: "linux",
      baseCwd: root,
    });
    assert.equal(cfgMissing.network.allowUnixSockets, undefined);

    const fakeManager = {
      initialize: async () => {},
      updateConfig: () => {},
      wrapWithSandbox: async (cmd: string) => cmd,
      cleanupAfterCommand: () => {},
      reset: async () => {},
      getSocksProxyPort: () => undefined,
    } as unknown as Parameters<typeof wrapShellCommand>[0];
    await assert.rejects(
      () => wrapShellCommand(fakeManager, "echo hi", join(root, "no-such-dir")),
      /Working directory does not exist/,
    );
  } finally {
    if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prevSock;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("package entrypoint exports default plugin and createSandboxPlugin", async () => {
  const entry = await import("../src/index.js");
  assert.ok(entry.default);
  assert.equal(typeof entry.createSandboxPlugin, "function");
});

test("buildRuntimeConfig readOnly overrides filesystem.disabled and clears allowWrite", () => {
  const cfg = buildRuntimeConfig({
    config: {
      ...DEFAULT_CONFIG,
      filesystem: {
        disabled: true,
        allowRead: ["."],
        allowWrite: [".", "/tmp"],
        denyRead: [],
        denyWrite: [],
      },
    },
    platform: "linux",
    baseCwd: "/tmp",
    readOnly: true,
  });
  assert.equal(cfg.filesystem.disabled, false);
  assert.deepEqual(cfg.filesystem.allowWrite, []);
});

test("buildRuntimeConfig delegates allowedDomains to askCallback when allowedPorts is non-empty", () => {
  const cfg = buildRuntimeConfig({
    config: {
      ...DEFAULT_CONFIG,
      network: {
        allowedDomains: ["github.com"],
        deniedDomains: [],
        allowedPorts: [443],
      },
    },
    platform: "linux",
    baseCwd: "/tmp",
  });
  assert.deepEqual(cfg.network.allowedDomains, []);
  assert.equal(cfg.network.strictAllowlist, false);
});

test("wrapShellCommand validates socksProxyPort range", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-sandbox-socks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wrappedCommands: string[] = [];
  let port: number | undefined = 1080;
  const fakeManager = {
    wrapWithSandbox: async (cmd: string) => {
      wrappedCommands.push(cmd);
      return cmd;
    },
    getSocksProxyPort: () => port,
  } as unknown as Parameters<typeof wrapShellCommand>[0];

  await wrapShellCommand(fakeManager, "echo ok", dir, undefined, true);
  port = 70000;
  await wrapShellCommand(fakeManager, "echo out-of-range", dir, undefined, true);
  assert.equal(wrappedCommands.length, 2);
});

test("wrapShellCommand injects ssh() on darwin only for POSIX shells", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-sandbox-darwin-ssh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wrappedCommands: string[] = [];
  const fakeManager = {
    wrapWithSandbox: async (cmd: string) => {
      wrappedCommands.push(cmd);
      return cmd;
    },
    getSocksProxyPort: () => 1080,
  } as unknown as Parameters<typeof wrapShellCommand>[0];

  await wrapShellCommand(fakeManager, "ssh host", dir, "/bin/zsh", true, "darwin");
  await wrapShellCommand(fakeManager, "ssh host", dir, "/usr/local/bin/fish", true, "darwin");
  await wrapShellCommand(fakeManager, "ssh host", dir, "/bin/bash", true, "linux");

  assert.match(wrappedCommands[0]!, /^ssh\(\) \{ \/usr\/bin\/ssh /);
  assert.equal(wrappedCommands[1], "ssh host");
  assert.equal(wrappedCommands[2], "ssh host");
});

test("buildRuntimeConfig unconditionally protects security configs even when denyWrite is customized", () => {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-sandbox-mandatory-"));
  try {
    const rtCfg = buildRuntimeConfig({
      config: {
        ...DEFAULT_CONFIG,
        filesystem: {
          denyRead: [],
          allowWrite: ["."],
          denyWrite: [".env"],
          denyMandatoryCwdFiles: true,
        },
      },
      allowances: { domains: [], readPaths: [], writePaths: [] },
      baseCwd: cwd,
    });
    const denyWrite = rtCfg.filesystem.denyWrite ?? [];
    assert.ok(denyWrite.includes(join(cwd, ".env")));
    assert.ok(denyWrite.includes(join(cwd, ".opencode/leak-guard.json")));
    assert.ok(denyWrite.includes(join(cwd, ".opencode/sandbox.json")));
    assert.ok(denyWrite.includes(join(cwd, "opencode.json")));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
