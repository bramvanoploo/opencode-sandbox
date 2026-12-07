import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  COMPANION_PLUGINS,
  detectCompanionPlugins,
  installCompanionPlugins,
  matchesCompanionSpec,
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
