import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  COMPANION_PLUGINS,
  compareSemver,
  createPluginUpdateTracker,
  detectCompanionPlugins,
  installCompanionPlugins,
  isNewerVersion,
  matchesCompanionSpec,
  resolveInstalledPluginVersion,
  TRIAD_PLUGINS,
  UPDATE_CHECK_INTERVAL_MS,
} from "../src/companions.js";

test("matchesCompanionSpec recognizes npm, versioned, and local path specs", () => {
  const mcpDef = COMPANION_PLUGINS[0]!;
  assert.equal(matchesCompanionSpec("@bramvanoploo/opencode-mcp-sandbox", mcpDef), true);
  assert.equal(matchesCompanionSpec("@bramvanoploo/opencode-mcp-sandbox@0.7.0", mcpDef), true);
  assert.equal(matchesCompanionSpec("/home/user/Projects/opencode-mcp-sandbox", mcpDef), true);
  assert.equal(matchesCompanionSpec("/home/user/Projects/opencode-sandbox", mcpDef), false);
});

test("detectCompanionPlugins detects missing, active, failed, and pendingRestart states", () => {
  const missing = detectCompanionPlugins([], []);
  assert.equal(missing.length, 2);
  for (const item of missing) {
    assert.equal(item.installed, false);
    assert.equal(item.active, false);
    assert.equal(item.pendingRestart, false);
    assert.equal(item.failedError, undefined);
  }

  const failed = detectCompanionPlugins(
    [
      {
        id: "opencode-mcp-sandbox",
        state: { status: "failed", error: "boom" },
      },
    ],
    [],
  );
  const failedMcp = failed.find((c) => c.id === "opencode-mcp-sandbox")!;
  assert.equal(failedMcp.installed, true);
  assert.equal(failedMcp.active, false);
  assert.equal(failedMcp.pendingRestart, false);
  assert.equal(failedMcp.failedError, "boom");

  const root = mkdtempSync(join(tmpdir(), "sb-comp-"));
  const globalPath = join(root, "opencode.json");
  const projectPath = join(root, "project-opencode.json");

  try {
    writeFileSync(
      globalPath,
      JSON.stringify({ plugins: ["@bramvanoploo/opencode-leak-guard@latest"] }),
      "utf8",
    );
    writeFileSync(
      projectPath,
      JSON.stringify({ plugin: ["/workspace/opencode-mcp-sandbox"] }),
      "utf8",
    );

    const status = detectCompanionPlugins(
      [
        {
          id: "opencode-mcp-sandbox",
          source: { type: "local", path: "/workspace/opencode-mcp-sandbox" },
          state: { status: "active" },
        },
      ],
      [globalPath, projectPath],
    );

    const mcp = status.find((c) => c.id === "opencode-mcp-sandbox")!;
    const lg = status.find((c) => c.id === "opencode-leak-guard")!;
    assert.equal(mcp.installed, true);
    assert.equal(mcp.active, true);
    assert.equal(mcp.pendingRestart, false);

    assert.equal(lg.installed, true);
    assert.equal(lg.active, false);
    assert.equal(lg.pendingRestart, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installCompanionPlugins installs missing plugins and handles ENOENT", async () => {
  const initial = detectCompanionPlugins([], []);
  const installedCalls: string[] = [];

  const resAll = await installCompanionPlugins("all", initial, async (pkg) => {
    installedCalls.push(pkg);
  });
  assert.equal(resAll.ok, true);
  assert.deepEqual(installedCalls, [
    "@bramvanoploo/opencode-mcp-sandbox",
    "@bramvanoploo/opencode-leak-guard",
  ]);

  const enoent = await installCompanionPlugins("opencode-leak-guard", initial, async () => {
    const err = new Error("spawn opencode ENOENT") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  });
  assert.equal(enoent.ok, false);
  assert.match(enoent.message, /opencode plugin add @bramvanoploo\/opencode-leak-guard/);

  const unknown = await installCompanionPlugins("not-a-plugin" as never, initial, async () => {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.message, /Unknown companion plugin/);
});

test("compareSemver and isNewerVersion handle standard and hyphenated prerelease versions", () => {
  assert.equal(compareSemver("v1.2.3", "1.2.3"), 0);
  assert.equal(compareSemver("1.2.4", "1.2.3"), 1);
  assert.equal(compareSemver("1.2.3", "1.2.3-rc.1"), 1);
  assert.equal(compareSemver("1.0.0-rc-2", "1.0.0-rc-1"), 1);
  assert.equal(isNewerVersion("1.0.0-rc-2", "1.0.0-rc-1"), true);
  assert.equal(isNewerVersion("1.0.0", "1.0.0"), false);
  assert.equal(isNewerVersion("", "1.0.0"), false);
});

test("resolveInstalledPluginVersion resolves self, local path, and cache node_modules", () => {
  const root = mkdtempSync(join(tmpdir(), "sb-ver-"));
  const localDir = join(root, "local-mcp");
  const cacheDir = join(root, "cache");
  const lgPkgDir = join(cacheDir, "opencode", "node_modules", "@bramvanoploo/opencode-leak-guard");
  try {
    mkdirSync(localDir, { recursive: true });
    mkdirSync(lgPkgDir, { recursive: true });
    writeFileSync(join(localDir, "package.json"), JSON.stringify({ version: "0.4.0" }), "utf8");
    writeFileSync(join(lgPkgDir, "package.json"), JSON.stringify({ version: "0.5.1" }), "utf8");

    const selfDef = TRIAD_PLUGINS.find((p) => p.id === "opencode-sandbox")!;
    const mcpDef = TRIAD_PLUGINS.find((p) => p.id === "opencode-mcp-sandbox")!;
    const lgDef = TRIAD_PLUGINS.find((p) => p.id === "opencode-leak-guard")!;

    assert.equal(
      resolveInstalledPluginVersion(selfDef, [], "opencode-sandbox", "0.8.1", {}),
      "0.8.1",
    );
    assert.equal(
      resolveInstalledPluginVersion(
        mcpDef,
        [{ id: "opencode-mcp-sandbox", source: { type: "local", path: localDir } }],
        "opencode-sandbox",
        "0.8.1",
        { XDG_CACHE_HOME: cacheDir },
      ),
      "0.4.0",
    );
    assert.equal(
      resolveInstalledPluginVersion(
        mcpDef,
        [{ id: "opencode-mcp-sandbox", source: { type: "local", path: join(localDir, "opencode-mcp-sandbox.js") } }],
        "opencode-sandbox",
        "0.8.1",
        { XDG_CACHE_HOME: cacheDir },
      ),
      "0.4.0",
    );
    assert.equal(
      resolveInstalledPluginVersion(lgDef, [], "opencode-sandbox", "0.8.1", {
        XDG_CACHE_HOME: cacheDir,
      }),
      "0.5.1",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createPluginUpdateTracker caches checks, retries after offline failures, and tracks session updates", async () => {
  const root = mkdtempSync(join(tmpdir(), "sb-tracker-"));
  const cacheDir = join(root, "cache");
  const mcpPkgDir = join(cacheDir, "opencode", "node_modules", "@bramvanoploo/opencode-mcp-sandbox");
  try {
    mkdirSync(mcpPkgDir, { recursive: true });
    writeFileSync(join(mcpPkgDir, "package.json"), JSON.stringify({ version: "0.2.0" }), "utf8");

    let clock = 1000;
    let online = false;
    let fetchCalls = 0;
    const updatedPkgs: string[] = [];

    const tracker = createPluginUpdateTracker("opencode-sandbox", {
      selfVersion: "0.8.0",
      now: () => clock,
      env: { XDG_CACHE_HOME: cacheDir },
      fetchLatestVersion: async (pkg) => {
        fetchCalls++;
        if (!online) return undefined;
        return pkg === "@bramvanoploo/opencode-sandbox" ? "0.8.2" : "0.2.1";
      },
      updatePlugin: async (pkg) => {
        updatedPkgs.push(pkg);
      },
    });

    // Offline check should not lock out the next background check for 6h.
    await tracker.checkAll([]);
    assert.equal(fetchCalls, 2);
    assert.equal(tracker.getSelfStatus([]).updateAvailable, false);

    online = true;
    clock += 1000;
    await tracker.checkAll([]);
    assert.equal(fetchCalls, 4);
    assert.equal(tracker.getSelfStatus([]).updateAvailable, true);

    // Within interval, checkAll uses cache without fetching again.
    clock += 1000;
    await tracker.checkAll([]);
    assert.equal(fetchCalls, 4);

    // After interval, checkAll fetches again.
    clock += UPDATE_CHECK_INTERVAL_MS + 1;
    await tracker.checkAll([]);
    assert.equal(fetchCalls, 6);

    const comps = tracker.enrichCompanions(detectCompanionPlugins([], []), []);
    const mcp = comps.find((c) => c.id === "opencode-mcp-sandbox")!;
    assert.equal(mcp.installed, false);
    assert.equal(mcp.updateAvailable, false);

    const updateRes = await tracker.updateTarget("all", []);
    assert.equal(updateRes.ok, true);
    assert.deepEqual(updatedPkgs, [
      "@bramvanoploo/opencode-sandbox",
      "@bramvanoploo/opencode-mcp-sandbox",
    ]);
    // Once updated in this session, updateAvailable stays false until restart.
    assert.equal(tracker.getSelfStatus([]).updateAvailable, false);
    await tracker.checkAll([], true);
    assert.equal(tracker.getSelfStatus([]).updateAvailable, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
