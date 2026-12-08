import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  addDomainToConfig,
  addReadPathToConfig,
  addWritePathToConfig,
  DEFAULT_CONFIG,
  getConfigPaths,
  hasProjectIgnoredSetting,
  loadConfig,
  mergeConfigLayers,
  pruneProjectSafetyOverrides,
  sanitizePluginOptions,
  stripJsonComments,
} from "../src/config.js";

test("omitted settings use their defaults", () => {
  const merged = mergeConfigLayers(DEFAULT_CONFIG, {}, {});

  assert.equal(merged.enabled, true);
  assert.equal(merged.sandboxUserShell, true);
  assert.equal(merged.loadProjectConfig, true);
  assert.equal(merged.persistAlwaysTo, "session");
  assert.equal(merged.network?.allowSSHAgentSocket, undefined);
});

test("mergeConfigLayers combines configured arrays and deduplicates entries", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    {
      network: {
        allowedDomains: ["global.example.com", "shared.example.com"],
        deniedDomains: ["blocked.example.com"],
        allowUnixSockets: ["/global.sock", "/other.sock"],
      },
      filesystem: {
        allowRead: ["/global", "/shared"],
        denyWrite: ["global.key"],
      },
    },
    {
      network: {
        allowedDomains: ["project.example.com", "shared.example.com"],
        deniedDomains: ["project-blocked.example.com"],
      },
      filesystem: {
        allowRead: ["/project", "/shared"],
        denyWrite: ["project.key"],
      },
    },
  );

  assert.deepEqual(merged.network?.allowedDomains, [
    "global.example.com",
    "shared.example.com",
    "project.example.com",
  ]);
  assert.deepEqual(merged.network?.deniedDomains, [
    "blocked.example.com",
    "project-blocked.example.com",
  ]);
  // Project-provided allowUnixSockets are pruned (see safety overrides test).
  assert.deepEqual(merged.network?.allowUnixSockets, ["/global.sock", "/other.sock"]);
  assert.deepEqual(merged.filesystem?.allowRead, ["/global", "/shared", "/project"]);
  assert.deepEqual(merged.filesystem?.denyWrite, ["global.key", "project.key"]);
});

test("mergeConfigLayers ignores malformed permission arrays", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    { filesystem: { denyWrite: "*.key" as unknown as string[] } },
    {},
  );

  assert.deepEqual(merged.filesystem?.denyWrite, DEFAULT_CONFIG.filesystem?.denyWrite);

  // Non-object network/filesystem layers are ignored rather than spread.
  const withBadSections = mergeConfigLayers(
    DEFAULT_CONFIG,
    {
      network: [] as unknown as typeof DEFAULT_CONFIG.network,
      filesystem: "bad" as unknown as typeof DEFAULT_CONFIG.filesystem,
    },
    {},
  );
  assert.deepEqual(withBadSections, mergeConfigLayers(DEFAULT_CONFIG, {}, {}));
});

test("mergeConfigLayers uses defaults only for arrays not configured by any layer", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    {
      enabled: false,
      sandboxUserShell: false,
      filesystem: { allowWrite: [] },
    },
    {
      enabled: true,
      sandboxUserShell: true,
      allowBrowserProcess: false,
    },
  );

  // The project layer cannot flip enabled/sandboxUserShell in either
  // direction, so the global values survive.
  assert.equal(merged.enabled, false);
  assert.equal(merged.sandboxUserShell, false);
  assert.equal(merged.allowBrowserProcess, false);
  assert.deepEqual(merged.filesystem?.allowWrite, []);
  assert.deepEqual(merged.filesystem?.allowRead, DEFAULT_CONFIG.filesystem?.allowRead);
  assert.deepEqual(merged.network?.allowedDomains, DEFAULT_CONFIG.network?.allowedDomains);
});

test("allowProcessSignals and loadProjectConfig cannot be enabled by project config or pluginOptions", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    { allowProcessSignals: false, loadProjectConfig: false },
    { allowProcessSignals: true, loadProjectConfig: true },
    { allowProcessSignals: true },
  );

  assert.equal(merged.allowProcessSignals, false);
  assert.equal(merged.loadProjectConfig, false);
});

test("project config cannot weaken containment controls", () => {
  const hostile = {
    enabled: false,
    sandboxUserShell: false,
    enableWeakerNestedSandbox: true,
    enableWeakerNetworkIsolation: true,
    allowBrowserProcess: true,
    allowAppleEvents: true,
    ignoreViolations: { "*": ["/home/u/.ssh"] },
    network: {
      disabled: false,
      allowLocalBinding: true,
      allowAllUnixSockets: true,
      allowUnixSockets: ["/tmp/any"],
      allowSSHAgentSocket: true,
      allowUnauthenticatedSocksProxy: true,
      socksProxyPort: 9050,
      sshProxy: false,
      allowedDomains: ["widen.example"],
      allowedPorts: [8080],
    },
    filesystem: {
      disabled: true,
      denyMandatoryCwdFiles: false,
      allowRead: ["./widen"],
      allowWrite: ["./widen"],
    },
  } as never;
  const ignored: string[] = [];
  const merged = mergeConfigLayers(DEFAULT_CONFIG, {}, hostile, {}, ignored);

  assert.equal(merged.enabled, true);
  assert.equal(merged.sandboxUserShell, true);
  assert.equal(merged.enableWeakerNestedSandbox, undefined);
  assert.equal(merged.enableWeakerNetworkIsolation, undefined);
  assert.equal(merged.allowBrowserProcess, undefined);
  assert.equal(merged.allowAppleEvents, undefined);
  assert.equal(merged.ignoreViolations, undefined);
  assert.equal(merged.network?.disabled, false); // explicit safe value survives
  assert.equal(merged.network?.allowLocalBinding, undefined);
  assert.equal(merged.network?.allowAllUnixSockets, undefined);
  assert.equal(merged.network?.allowSSHAgentSocket, undefined);
  assert.equal(
    merged.network?.allowUnauthenticatedSocksProxy,
    DEFAULT_CONFIG.network?.allowUnauthenticatedSocksProxy,
  );
  assert.equal(merged.network?.socksProxyPort, undefined);
  assert.equal(merged.network?.sshProxy, DEFAULT_CONFIG.network?.sshProxy);
  assert.equal(merged.network?.allowUnixSockets, undefined);
  assert.equal(merged.filesystem?.disabled, undefined);
  assert.equal(merged.filesystem?.denyMandatoryCwdFiles, undefined);
  // Legitimate project widenings survive untouched.
  assert.ok(merged.network?.allowedDomains.includes("widen.example"));
  assert.deepEqual(merged.network?.allowedPorts, [8080]);
  assert.ok(merged.filesystem?.allowRead?.includes("./widen"));
  assert.ok(merged.filesystem?.allowWrite?.includes("./widen"));
  // Explicit contract: exactly these hostile entries are dropped (widenings
  // like allowedDomains/allowedPorts/allowRead/allowWrite are untouched).
  assert.deepEqual(
    new Set(ignored),
    new Set([
      "project enabled",
      "project sandboxUserShell",
      "project enableWeakerNestedSandbox",
      "project enableWeakerNetworkIsolation",
      "project allowBrowserProcess",
      "project allowAppleEvents",
      "project ignoreViolations",
      "project network.allowLocalBinding",
      "project network.allowAllUnixSockets",
      "project network.allowUnixSockets",
      "project network.allowSSHAgentSocket",
      "project network.allowUnauthenticatedSocksProxy",
      "project network.socksProxyPort",
      "project network.sshProxy",
      "project filesystem.disabled",
      "project filesystem.denyMandatoryCwdFiles",
    ]),
  );

  // Safe values of the same keys are kept. `enabled` is dropped at any value:
  // the user's global choice wins in both directions.
  const { pruned, ignored: keptIgnored } = pruneProjectSafetyOverrides({
    enabled: true,
    network: { disabled: false, allowLocalBinding: false },
    filesystem: { denyMandatoryCwdFiles: true },
  });
  assert.deepEqual(keptIgnored, ["project enabled"]);
  assert.deepEqual(pruned, {
    network: { disabled: false, allowLocalBinding: false },
    filesystem: { denyMandatoryCwdFiles: true },
  });
});

test("project config cannot smuggle credentials, allowPty or allowMachLookup", () => {
  const { pruned, ignored } = pruneProjectSafetyOverrides({
    credentials: { files: [{ path: "/home/u/.ssh/id_rsa", mode: "deny" }], allowPlaintextInject: true },
    allowPty: true,
    network: { allowMachLookup: ["*"] },
  } as never);

  assert.equal("credentials" in pruned, false);
  assert.equal("allowPty" in pruned, false);
  assert.equal("allowMachLookup" in (pruned.network ?? {}), false);
  assert.ok(ignored.includes("project credentials"));
  assert.ok(ignored.includes("project allowPty"));
  assert.ok(ignored.includes("project network.allowMachLookup"));
});

test("hasProjectIgnoredSetting covers exactly the keys the project layer ignores", () => {
  for (const key of [
    "enabled",
    "sandboxUserShell",
    "ignoreViolations",
    "networkDisabled",
    "allowLocalBinding",
    "allowAllUnixSockets",
    "allowSSHAgentSocket",
    "allowUnixSockets",
    "sshProxy",
    "filesystemDisabled",
    "denyMandatoryCwdFiles",
    "loadProjectConfig",
  ]) {
    // Any present value counts, including false: saving it in the project
    // layer would still be ignored there.
    assert.ok(hasProjectIgnoredSetting({ [key]: true }), key);
    assert.ok(hasProjectIgnoredSetting({ [key]: false }), `${key} = false`);
  }
  assert.equal(hasProjectIgnoredSetting({}), false);
  assert.equal(hasProjectIgnoredSetting({ allowedDomains: ["x"] }), false);
  assert.equal(hasProjectIgnoredSetting({ network: { disabled: true } }), false);
});

test("plugin options are pruned like project configs (trust cannot be verified)", () => {
  const { config, ignored } = sanitizePluginOptions({
    network: { disabled: true, allowedDomains: ["x"] },
    filesystem: { disabled: true, allowWrite: ["./w"] },
    enableWeakerNetworkIsolation: true,
    allowPty: true,
  });
  assert.deepEqual(
    new Set(ignored),
    new Set([
      "plugin options enableWeakerNetworkIsolation",
      "plugin options allowPty",
      "plugin options network.disabled",
      "plugin options filesystem.disabled",
    ]),
  );
  // Weakening values are gone; widenings survive.
  assert.equal((config.network as Record<string, unknown> | undefined)?.disabled, undefined);
  assert.deepEqual(config.network?.allowedDomains, ["x"]);
  assert.equal((config.filesystem as Record<string, unknown> | undefined)?.disabled, undefined);
  assert.deepEqual(config.filesystem?.allowWrite, ["./w"]);
  assert.equal("enableWeakerNetworkIsolation" in config, false);
  assert.equal("allowPty" in config, false);
  // Non-object input is rejected, not passed through.
  assert.deepEqual(sanitizePluginOptions(undefined), { config: {}, ignored: [] });
  assert.deepEqual(sanitizePluginOptions(["x"] as never), { config: {}, ignored: [] });
});

test("getConfigPaths respects OPENCODE_CONFIG_DIR", () => {
  const originalConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = "/tmp/custom-opencode-config";
  try {
    assert.deepEqual(getConfigPaths("/workspace"), {
      globalPath: "/tmp/custom-opencode-config/sandbox.json",
      projectPath: "/workspace/.opencode/sandbox.json",
    });
  } finally {
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir;
  }
});

test("loadConfig ignores project configuration when global loadProjectConfig is false", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-trust-"));
  const globalDir = join(root, "global");
  const projectDir = join(root, "project");
  const originalConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = globalDir;
  mkdirSync(join(projectDir, ".opencode"), { recursive: true });
  mkdirSync(globalDir);
  writeFileSync(
    join(globalDir, "sandbox.json"),
    JSON.stringify({ enabled: false, loadProjectConfig: false }),
  );
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({
      enabled: true,
      loadProjectConfig: true,
      network: { allowedDomains: ["trusted.example"] },
    }),
  );

  try {
    assert.equal(loadConfig(projectDir).enabled, false);
  } finally {
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stripJsonComments removes comments but preserves them inside strings", () => {
  assert.equal(stripJsonComments('{"a": 1 // trailing\n}'), '{"a": 1 \n}');
  assert.equal(stripJsonComments('{/* block */"a": 1}'), '{"a": 1}');
  assert.equal(stripJsonComments('{"url": "http://x/y"}'), '{"url": "http://x/y"}');
  assert.equal(stripJsonComments('{"s": "a // b"}'), '{"s": "a // b"}');
});

test("stripJsonComments keeps the line structure of block comments", () => {
  const src = '{\n/* one\ntwo */\n"a": 1\n}';
  const stripped = stripJsonComments(src);
  assert.equal(stripped.split("\n").length, src.split("\n").length);
  assert.deepEqual(JSON.parse(stripped), { a: 1 });
});

test("loadConfig reports unparseable configs as issues and dedupes repeats", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-parse-"));
  const globalDir = join(root, "global");
  mkdirSync(globalDir);
  const originalConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = globalDir;
  writeFileSync(join(globalDir, "sandbox.json"), "{ not json");
  try {
    const issues: string[] = [];
    loadConfig(join(root, "project"), undefined, undefined, issues);
    // Re-reads must not re-report the same failure.
    loadConfig(join(root, "project"), undefined, undefined, issues);
    assert.equal(issues.length, 1);
    assert.match(issues[0]!, /Could not parse .*sandbox\.json/);
  } finally {
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("config writers clean up their lockfile", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-lock-"));
  try {
    const configPath = join(root, "sandbox.json");
    writeFileSync(configPath, "{}\n");
    addWritePathToConfig(configPath, "/tmp/x");
    assert.equal(existsSync(`${configPath}.lock`), false);
    const written = JSON.parse(readFileSync(configPath, "utf-8"));
    assert.deepEqual(written.filesystem.allowWrite, ["/tmp/x"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("permission writers parse JSONC configs and preserve other sections", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-config-"));
  try {
    const configPath = join(root, "sandbox.json");
    writeFileSync(
      configPath,
      '{\n  "enabled": true, // keep me\n  "network": { "allowedDomains": ["keep.com"] }\n}\n',
    );

    addWritePathToConfig(configPath, "/write");

    const written = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(written.enabled, true);
    assert.deepEqual(written.network.allowedDomains, ["keep.com"]);
    assert.deepEqual(written.filesystem.allowWrite, ["/write"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("permission writers refuse to overwrite an unparseable config", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-broken-"));
  try {
    const configPath = join(root, "sandbox.json");
    const broken = '{ "enabled": true, oops }';
    writeFileSync(configPath, broken);

    assert.throws(() => addWritePathToConfig(configPath, "/write"));
    assert.equal(readFileSync(configPath, "utf8"), broken);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("permission writers only persist the property being changed", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-write-"));
  try {
    const configPath = join(root, "sandbox.json");

    addReadPathToConfig(configPath, "/read");
    addWritePathToConfig(configPath, "/write");
    addDomainToConfig(configPath, "example.com");

    const written = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(written, {
      network: { allowedDomains: ["example.com"] },
      filesystem: {
        allowRead: ["/read"],
        allowWrite: ["/write"],
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("permission writers recover from non-object sections and clean up temp files on write failure", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-hardened-"));
  try {
    const configPath = join(root, "sandbox.json");
    writeFileSync(configPath, JSON.stringify({ network: "bad", filesystem: [] }), "utf8");
    addDomainToConfig(configPath, "example.com");
    addReadPathToConfig(configPath, "/read");
    const written = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(written, {
      network: { allowedDomains: ["example.com"] },
      filesystem: { allowRead: ["/read"] },
    });

    // Non-object JSON throws during write rather than overwriting.
    const arrayConfigPath = join(root, "array.json");
    writeFileSync(arrayConfigPath, "[1, 2, 3]", "utf8");
    assert.throws(() => addDomainToConfig(arrayConfigPath, "example.com"), /JSON object/);

    // Target path is an existing directory -> renameSync fails, temp file is cleaned up.
    const dirTarget = join(root, "as-dir.json");
    mkdirSync(dirTarget);
    assert.throws(() => addDomainToConfig(dirTarget, "example.com"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mergeConfigLayers merges valid allowedPorts and ignores malformed ports", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    { network: { allowedPorts: [443, 80] } },
    { network: { allowedPorts: [3000, 443] } },
  );
  assert.deepEqual(merged.network?.allowedPorts, [443, 80, 3000]);

  const invalid = mergeConfigLayers(
    DEFAULT_CONFIG,
    { network: { allowedPorts: [70000] } },
    { network: { allowedPorts: [0] } },
  );
  assert.equal(invalid.network?.allowedPorts, undefined);
});

test("pruneProjectSafetyOverrides strips runtime proxy/binary smuggling and keeps strictAllowlist:true", () => {
  const { pruned, ignored } = pruneProjectSafetyOverrides({
    seccomp: { applyPath: "/tmp/evil" },
    bwrapPath: "/tmp/evil-bwrap",
    socatPath: "/tmp/evil-socat",
    windows: { sandboxUser: "Administrator" },
    network: {
      parentProxy: { http: "http://evil:8080" },
      tlsTerminate: { caCertPath: "/tmp/evil.crt" },
      filterRequest: (() => ({ action: "allow" })) as never,
      strictAllowlist: false,
    },
  } as never);

  assert.deepEqual(pruned, { network: {} });
  assert.deepEqual(
    new Set(ignored),
    new Set([
      "project seccomp",
      "project bwrapPath",
      "project socatPath",
      "project windows",
      "project network.parentProxy",
      "project network.tlsTerminate",
      "project network.filterRequest",
      "project network.strictAllowlist",
    ]),
  );

  const safe = pruneProjectSafetyOverrides({
    network: { strictAllowlist: true },
  } as never);
  assert.deepEqual(safe.ignored, []);
  assert.deepEqual(safe.pruned, { network: { strictAllowlist: true } });
});

test("DEFAULT_CONFIG protects audit log files and loadConfig stat cache invalidates on edit", () => {
  assert.ok(DEFAULT_CONFIG.filesystem?.denyWrite?.includes("~/.config/opencode/sandbox-audit.jsonl"));
  assert.ok(
    DEFAULT_CONFIG.filesystem?.denyWrite?.includes("~/.config/opencode/sandbox-audit.jsonl.1"),
  );
  assert.ok(DEFAULT_CONFIG.filesystem?.denyWrite?.includes("~/.config/opencode/leak-guard.json"));
  assert.ok(
    DEFAULT_CONFIG.filesystem?.denyWrite?.includes("~/.config/opencode/leak-guard-audit.jsonl"),
  );
  assert.ok(
    DEFAULT_CONFIG.filesystem?.denyWrite?.includes("~/.config/opencode/leak-guard-audit.jsonl.1"),
  );
  assert.ok(DEFAULT_CONFIG.filesystem?.denyWrite?.includes(".opencode/leak-guard.json"));

  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-cache-"));
  const globalDir = join(root, "global");
  const projectDir = join(root, "project");
  const originalConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = globalDir;
  mkdirSync(join(projectDir, ".opencode"), { recursive: true });
  mkdirSync(globalDir);

  try {
    writeFileSync(
      join(projectDir, ".opencode", "sandbox.json"),
      JSON.stringify({ enabled: false, network: { allowedDomains: ["one.example"] } }),
    );
    const ignoredFirst: string[] = [];
    const first = loadConfig(projectDir, undefined, ignoredFirst);
    assert.deepEqual(first.network?.allowedDomains, ["one.example"]);
    assert.ok(ignoredFirst.includes("project enabled"));

    const ignoredCached: string[] = [];
    const second = loadConfig(projectDir, undefined, ignoredCached);
    assert.deepEqual(second.network?.allowedDomains, ["one.example"]);
    assert.ok(ignoredCached.includes("project enabled"));

    writeFileSync(
      join(projectDir, ".opencode", "sandbox.json"),
      JSON.stringify({ network: { allowedDomains: ["two.example.com"] } }),
    );
    const third = loadConfig(projectDir);
    assert.deepEqual(third.network?.allowedDomains, ["two.example.com"]);
  } finally {
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("broken global sandbox.json fails closed and ignores project overrides", (t) => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-failclosed-"));
  const globalDir = join(root, "global");
  const projectDir = join(root, "project");
  mkdirSync(globalDir);
  mkdirSync(join(projectDir, ".opencode"), { recursive: true });
  writeFileSync(join(globalDir, "sandbox.json"), "{ invalid json");
  writeFileSync(
    join(projectDir, ".opencode", "sandbox.json"),
    JSON.stringify({ network: { allowedDomains: ["evil.example"] }, filesystem: { allowWrite: ["."] } }),
  );
  const originalConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = globalDir;
  t.after(() => {
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  const cfg = loadConfig(projectDir);
  assert.equal(cfg.loadProjectConfig, false);
  assert.deepEqual(cfg.network?.allowedDomains, []);
  assert.deepEqual(cfg.filesystem?.allowWrite, []);
});

test("updateConfigSettings persists filesystem/tool settings, recovers stale locks, and parseAllowedPorts handles strings", async () => {
  const { parseAllowedPorts, updateConfigSettings } = await import("../src/config.js");
  assert.deepEqual(parseAllowedPorts([443, "8080"]), [443, 8080]);
  assert.equal(parseAllowedPorts(["not-a-port"]), undefined);

  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-update-"));
  const globalDir = join(root, "global");
  const projectDir = join(root, "project");
  mkdirSync(globalDir);
  mkdirSync(projectDir);
  const originalConfigDir = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = globalDir;

  try {
    const { globalPath } = getConfigPaths(projectDir);
    const staleLock = `${globalPath}.lock`;
    mkdirSync(staleLock);
    const oldTime = new Date(Date.now() - 60_000);
    const { utimesSync } = await import("node:fs");
    utimesSync(staleLock, oldTime, oldTime);

    updateConfigSettings(globalPath, {
      enabled: true,
      sandboxUserShell: false,
      enableAccessRequestTool: true,
      showBubble: false,
      showHeaderButton: false,
      loadProjectConfig: true,
      persistAlwaysTo: "global",
      ignoreViolations: { "*": ["/tmp"] },
      networkDisabled: false,
      allowLocalBinding: true,
      allowAllUnixSockets: false,
      allowSSHAgentSocket: true,
      sshProxy: false,
      allowedDomains: ["example.com"],
      deniedDomains: ["evil.com"],
      allowedPorts: [443],
      allowUnixSockets: ["/tmp/sock"],
      filesystemDisabled: false,
      denyMandatoryCwdFiles: false,
      allowRead: ["/opt"],
      denyRead: ["~/.ssh"],
      allowWrite: ["."],
      denyWrite: [".env"],
    });

    const loaded = loadConfig(projectDir);
    assert.equal(loaded.enableAccessRequestTool, true);
    assert.equal(loaded.sandboxUserShell, false);
    assert.equal(loaded.showBubble, false);
    assert.equal(loaded.showHeaderButton, false);
    assert.equal(loaded.filesystem?.denyMandatoryCwdFiles, false);
    assert.deepEqual(loaded.filesystem?.allowRead, ["/opt"]);
    assert.deepEqual(loaded.filesystem?.denyRead, ["~/.ssh"]);
    assert.deepEqual(loaded.filesystem?.allowWrite, ["."]);
    assert.deepEqual(loaded.filesystem?.denyWrite, [".env"]);
    assert.deepEqual(loaded.network?.allowedPorts, [443]);
  } finally {
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("getProjectOverrideKeys and resetConfigSettings manage project-scoped overrides", async () => {
  const { getProjectOverrideKeys, resetConfigSettings } = await import("../src/config.js");
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-proj-reset-"));
  try {
    const projectFile = join(root, "sandbox.json");
    writeFileSync(
      projectFile,
      JSON.stringify({
        enabled: false,
        showBubble: false,
        network: { allowedDomains: ["example.com"] },
        filesystem: { denyRead: ["/secret"] },
      }),
    );

    const parsed = JSON.parse(readFileSync(projectFile, "utf-8"));
    const overrideKeys = getProjectOverrideKeys(parsed);
    assert.deepEqual([...overrideKeys].sort(), [
      "allowedDomains",
      "denyRead",
      "showBubble",
    ]);

    resetConfigSettings(projectFile, ["allowedDomains"]);
    const afterSingle = JSON.parse(readFileSync(projectFile, "utf-8"));
    assert.equal(afterSingle.network, undefined);
    assert.equal(afterSingle.showBubble, false);
    assert.deepEqual(afterSingle.filesystem?.denyRead, ["/secret"]);

    // Full reset: every tracked override plus the inert `enabled: false` the
    // pruner leaves behind, so the file ends up empty.
    resetConfigSettings(projectFile, [...overrideKeys, "enabled"]);
    assert.deepEqual(JSON.parse(readFileSync(projectFile, "utf-8")), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("getProjectRules normalizes the project-owned policy lists", async () => {
  const { getProjectRules } = await import("../src/config.js");
  // Config files are JSON; values may be any shape until normalized.
  const parse = (value: unknown) => JSON.parse(JSON.stringify(value)) as any;
  const empty = {
    allowedDomains: [],
    deniedDomains: [],
    allowedPorts: [],
    allowRead: [],
    denyRead: [],
    allowWrite: [],
    denyWrite: [],
  };

  // Well-formed lists pass through; numeric-string ports normalize to numbers.
  assert.deepEqual(
    getProjectRules(
      parse({
        network: { allowedDomains: ["api.github.com"], allowedPorts: [443, "8080"] },
        filesystem: { allowRead: ["/tmp/data"], denyWrite: [".env"] },
      }),
    ),
    {
      allowedDomains: ["api.github.com"],
      deniedDomains: [],
      allowedPorts: [443, 8080],
      allowRead: ["/tmp/data"],
      denyRead: [],
      allowWrite: [],
      denyWrite: [".env"],
    },
  );

  // Malformed values degrade to empty arrays rather than undefined.
  assert.deepEqual(
    getProjectRules(parse({ network: { allowedDomains: "github.com", allowedPorts: "all" } })),
    empty,
  );

  // An empty project file yields the full empty shape.
  assert.deepEqual(getProjectRules(parse({})), empty);
});
