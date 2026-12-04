import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  addDomainToConfig,
  addReadPathToConfig,
  addWritePathToConfig,
  DEFAULT_CONFIG,
  getConfigPaths,
  loadConfig,
  mergeConfigLayers,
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
        allowUnixSockets: ["/global.sock"],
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
        allowUnixSockets: ["/project.sock"],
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
  assert.deepEqual(merged.network?.allowUnixSockets, ["/global.sock", "/project.sock"]);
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
      allowBrowserProcess: true,
    },
  );

  assert.equal(merged.enabled, true);
  assert.equal(merged.sandboxUserShell, true);
  assert.equal(merged.allowBrowserProcess, true);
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
    JSON.stringify({ enabled: true, loadProjectConfig: true }),
  );

  try {
    assert.equal(loadConfig(projectDir).enabled, false);
    assert.equal(loadConfig(projectDir, undefined, true).enabled, true);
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
