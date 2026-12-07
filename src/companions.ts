import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

import { stripJsonComments } from "./config.js";

const execFileAsync = promisify(execFile);

export type CompanionPluginId = "opencode-mcp-sandbox" | "opencode-leak-guard";

export interface CompanionPluginDef {
  id: CompanionPluginId;
  packageName: string;
  title: string;
  summary: string;
  recommendation: string;
  repoUrl: string;
  npmUrl: string;
}

export interface CompanionPluginStatus extends CompanionPluginDef {
  installed: boolean;
  active: boolean;
  pendingRestart: boolean;
  failedError?: string;
}

export interface LoadedPluginInfo {
  id?: string;
  source?: {
    type?: string;
    target?: string;
    path?: string;
  };
  state?: {
    status?: string;
    error?: string;
  };
}

export const COMPANION_PLUGINS: readonly CompanionPluginDef[] = [
  {
    id: "opencode-mcp-sandbox",
    packageName: "@bramvanoploo/opencode-mcp-sandbox",
    title: "opencode-mcp-sandbox",
    summary: "OS-level sandboxing and per-server controls for local and remote MCP servers.",
    recommendation:
      "Strongly recommended: isolates MCP server processes so third-party tools cannot bypass your sandbox rules or silently exfiltrate data.",
    repoUrl: "https://github.com/bramvanoploo/opencode-mcp-sandbox",
    npmUrl: "https://www.npmjs.com/package/@bramvanoploo/opencode-mcp-sandbox",
  },
  {
    id: "opencode-leak-guard",
    packageName: "@bramvanoploo/opencode-leak-guard",
    title: "opencode-leak-guard",
    summary:
      "Closes websearch, webfetch redirect, remote Git reference, push, and outbound LLM secret leaks.",
    recommendation:
      "Strongly recommended: closes data-exfiltration channels that OS-level process sandboxing alone does not cover, including websearch, webfetch redirects, and outbound LLM secret scanning.",
    repoUrl: "https://github.com/bramvanoploo/opencode-leak-guard",
    npmUrl: "https://www.npmjs.com/package/@bramvanoploo/opencode-leak-guard",
  },
];

function stripPackageVersion(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) return trimmed;
    const atIdx = trimmed.indexOf("@", slashIdx + 1);
    return atIdx === -1 ? trimmed : trimmed.slice(0, atIdx);
  }
  const atIdx = trimmed.indexOf("@");
  return atIdx === -1 ? trimmed : trimmed.slice(0, atIdx);
}

export function matchesCompanionSpec(
  spec: string,
  def: { id: string; packageName: string },
): boolean {
  const trimmed = spec.trim();
  if (!trimmed) return false;

  const pkg = stripPackageVersion(trimmed);
  if (pkg === def.packageName || pkg === def.id) {
    return true;
  }

  const normalizedPath = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = basename(normalizedPath);
  return base === def.id || base === `${def.id}.js` || base === `${def.id}.ts`;
}

function readConfiguredPluginSpecs(configPaths: readonly string[]): string[] {
  const specs: string[] = [];
  for (const configPath of configPaths) {
    if (!configPath || !existsSync(configPath)) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(configPath, "utf8"))) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      for (const key of ["plugins", "plugin"] as const) {
        const value = record[key];
        if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === "string" && item.trim()) {
              specs.push(item.trim());
            }
          }
        }
      }
    } catch {
      // Ignore unparseable config files during companion detection.
    }
  }
  return specs;
}

function matchesLoadedPlugin(
  plugin: LoadedPluginInfo,
  def: { id: string; packageName: string },
): boolean {
  if (plugin.id === def.id) return true;
  if (plugin.source?.type === "package" && typeof plugin.source.target === "string") {
    return matchesCompanionSpec(plugin.source.target, def);
  }
  if (plugin.source?.type === "local" && typeof plugin.source.path === "string") {
    return matchesCompanionSpec(plugin.source.path, def);
  }
  return false;
}

export function getOpenCodeConfigCandidates(globalConfigDir: string, projectDir: string): string[] {
  return [
    join(globalConfigDir, "opencode.json"),
    join(globalConfigDir, "opencode.jsonc"),
    join(projectDir, "opencode.json"),
    join(projectDir, "opencode.jsonc"),
    join(projectDir, ".opencode", "opencode.json"),
    join(projectDir, ".opencode", "opencode.jsonc"),
  ];
}

export function detectCompanionPlugins(
  loadedPlugins: ReadonlyArray<LoadedPluginInfo>,
  openCodeConfigPaths: readonly string[],
): CompanionPluginStatus[] {
  const configuredSpecs = readConfiguredPluginSpecs(openCodeConfigPaths);

  return COMPANION_PLUGINS.map((def) => {
    const loaded = loadedPlugins.find((p) => matchesLoadedPlugin(p, def));
    const configuredInFile = configuredSpecs.some((spec) => matchesCompanionSpec(spec, def));
    const failedError =
      loaded?.state?.status === "failed"
        ? (loaded.state.error ?? "Failed to load plugin")
        : undefined;
    const active = Boolean(loaded) && !failedError;
    const installed = active || configuredInFile || Boolean(failedError);
    const pendingRestart = configuredInFile && !active && !failedError;

    return {
      ...def,
      installed,
      active,
      pendingRestart,
      ...(failedError !== undefined ? { failedError } : {}),
    };
  });
}

async function runOpenCodePluginCommand(
  subcommand: "add" | "update",
  packageName: string,
): Promise<void> {
  await execFileAsync("opencode", ["plugin", subcommand, packageName], {
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
}

function formatPluginCliError(
  subcommand: "add" | "update",
  actionVerb: "install" | "update",
  packageName: string,
  succeededNames: readonly string[],
  succeededVerb: string,
  error: unknown,
): { ok: false; message: string } {
  const err = error as NodeJS.ErrnoException & { stderr?: string };
  if (err.code === "ENOENT") {
    return {
      ok: false,
      message: `OpenCode CLI ("opencode") was not found on PATH. Run manually: opencode plugin ${subcommand} ${packageName}`,
    };
  }
  const detail = err.stderr?.trim() || (error instanceof Error ? error.message : String(error));
  const prefix =
    succeededNames.length > 0 ? `${succeededVerb} ${succeededNames.join(" and ")}; ` : "";
  return {
    ok: false,
    message: `${prefix}Failed to ${actionVerb} ${packageName}: ${detail}`,
  };
}

export async function defaultInstallOpenCodePlugin(packageName: string): Promise<void> {
  await runOpenCodePluginCommand("add", packageName);
}

export async function installCompanionPlugins(
  target: CompanionPluginId | "all",
  currentStatuses: ReadonlyArray<CompanionPluginStatus>,
  installFn: (packageName: string) => Promise<void> = defaultInstallOpenCodePlugin,
): Promise<{ ok: boolean; message: string }> {
  const toInstall =
    target === "all"
      ? currentStatuses.filter((c) => !c.installed)
      : currentStatuses.filter((c) => c.id === target);

  if (toInstall.length === 0) {
    if (target !== "all") {
      return {
        ok: false,
        message: `Unknown companion plugin: ${String(target)}`,
      };
    }
    return {
      ok: true,
      message: "All companion plugins are already installed.",
    };
  }

  const installedNames: string[] = [];
  for (const plugin of toInstall) {
    if (plugin.installed && target !== "all") {
      return {
        ok: true,
        message: `${plugin.title} is already installed.`,
      };
    }
    try {
      await installFn(plugin.packageName);
      installedNames.push(plugin.title);
    } catch (error) {
      return formatPluginCliError("add", "install", plugin.packageName, installedNames, "Installed", error);
    }
  }

  return {
    ok: true,
    message: `Installed ${installedNames.join(" and ")}. Restart OpenCode to activate.`,
  };
}

export type TriadPluginId = "opencode-sandbox" | "opencode-mcp-sandbox" | "opencode-leak-guard";

export interface TriadPluginDef {
  id: TriadPluginId;
  packageName: string;
  title: string;
}

export interface PluginUpdateInfo {
  id: TriadPluginId;
  packageName: string;
  title: string;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  checkedAt?: number;
}

export const TRIAD_PLUGINS: readonly TriadPluginDef[] = [
  {
    id: "opencode-sandbox",
    packageName: "@bramvanoploo/opencode-sandbox",
    title: "opencode-sandbox",
  },
  ...COMPANION_PLUGINS.map(({ id, packageName, title }) => ({ id, packageName, title })),
];

export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const clean = v.trim().replace(/^v/i, "");
    const dashIdx = clean.indexOf("-");
    const core = dashIdx === -1 ? clean : clean.slice(0, dashIdx);
    const pre = dashIdx === -1 ? "" : clean.slice(dashIdx + 1);
    const parts = core.split(".").map((n) => Number.parseInt(n, 10));
    return {
      major: Number.isFinite(parts[0]) ? parts[0] : 0,
      minor: Number.isFinite(parts[1]) ? parts[1] : 0,
      patch: Number.isFinite(parts[2]) ? parts[2] : 0,
      pre,
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre > pb.pre ? 1 : -1;
}

export function isNewerVersion(latest: string, current: string): boolean {
  if (!latest.trim() || !current.trim()) return false;
  return compareSemver(latest, current) > 0;
}

function readPackageVersionFromFile(pkgJsonPath: string | URL): string | undefined {
  try {
    if (!existsSync(pkgJsonPath)) return undefined;
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function readSelfPluginVersion(): string | undefined {
  for (const rel of ["../package.json", "../../package.json"]) {
    try {
      const v = readPackageVersionFromFile(new URL(rel, import.meta.url));
      if (v) return v;
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

export function resolveInstalledPluginVersion(
  def: TriadPluginDef,
  loadedPlugins: ReadonlyArray<LoadedPluginInfo>,
  selfId: TriadPluginId,
  selfVersion?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (def.id === selfId && selfVersion) {
    return selfVersion;
  }

  const loaded = loadedPlugins.find((p) => matchesLoadedPlugin(p, def));

  if (loaded?.source?.type === "local" && typeof loaded.source.path === "string") {
    const localDir = /\.(?:[cm]?js|[cm]?ts)$/i.test(loaded.source.path)
      ? dirname(loaded.source.path)
      : loaded.source.path;
    const v = readPackageVersionFromFile(join(localDir, "package.json"));
    if (v) return v;
  }

  const cacheRoot = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  const configRoot = env.OPENCODE_CONFIG_DIR?.trim() || env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const candidates = [
    join(cacheRoot, "opencode", "node_modules", def.packageName, "package.json"),
    join(configRoot, "opencode", "node_modules", def.packageName, "package.json"),
    join(homedir(), ".opencode", "node_modules", def.packageName, "package.json"),
  ];
  for (const candidate of candidates) {
    const v = readPackageVersionFromFile(candidate);
    if (v) return v;
  }

  return undefined;
}

export async function defaultFetchLatestNpmVersion(packageName: string): Promise<string | undefined> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === "string" && data.version.trim() ? data.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

export async function defaultUpdateOpenCodePlugin(packageName: string): Promise<void> {
  await runOpenCodePluginCommand("update", packageName);
}

export interface PluginUpdateTrackerDeps {
  fetchLatestVersion?: (packageName: string) => Promise<string | undefined>;
  updatePlugin?: (packageName: string) => Promise<void>;
  now?: () => number;
  selfVersion?: string;
  env?: NodeJS.ProcessEnv;
}

export function createPluginUpdateTracker(selfId: TriadPluginId, deps: PluginUpdateTrackerDeps = {}) {
  const fetchLatest = deps.fetchLatestVersion ?? defaultFetchLatestNpmVersion;
  const updateFn = deps.updatePlugin ?? defaultUpdateOpenCodePlugin;
  const now = deps.now ?? (() => Date.now());
  const selfVersion = deps.selfVersion ?? readSelfPluginVersion();
  const env = deps.env ?? process.env;

  const cache = new Map<TriadPluginId, PluginUpdateInfo>();
  const updatedInSession = new Set<TriadPluginId>();
  let lastCheckedAt = 0;

  const computeEntry = (
    def: TriadPluginDef,
    loadedPlugins: ReadonlyArray<LoadedPluginInfo>,
    latestVersion?: string,
    checkedAt?: number,
  ): PluginUpdateInfo => {
    const installedVersion = resolveInstalledPluginVersion(def, loadedPlugins, selfId, selfVersion, env);
    const prev = cache.get(def.id);
    const effectiveLatest = latestVersion ?? prev?.latestVersion;
    const updateAvailable =
      !updatedInSession.has(def.id) &&
      Boolean(installedVersion && effectiveLatest) &&
      isNewerVersion(effectiveLatest!, installedVersion!);
    return {
      id: def.id,
      packageName: def.packageName,
      title: def.title,
      ...(installedVersion !== undefined ? { installedVersion } : {}),
      ...(effectiveLatest !== undefined ? { latestVersion: effectiveLatest } : {}),
      updateAvailable,
      ...(checkedAt !== undefined
        ? { checkedAt }
        : prev?.checkedAt !== undefined
          ? { checkedAt: prev.checkedAt }
          : {}),
    };
  };

  return {
    async checkAll(
      loadedPlugins: ReadonlyArray<LoadedPluginInfo>,
      forceRefresh = false,
    ): Promise<ReadonlyMap<TriadPluginId, PluginUpdateInfo>> {
      const ts = now();
      if (!forceRefresh && lastCheckedAt > 0 && ts - lastCheckedAt < UPDATE_CHECK_INTERVAL_MS) {
        for (const def of TRIAD_PLUGINS) {
          cache.set(def.id, computeEntry(def, loadedPlugins));
        }
        return cache;
      }

      let attempted = 0;
      let succeeded = 0;
      await Promise.all(
        TRIAD_PLUGINS.map(async (def) => {
          const installedVersion = resolveInstalledPluginVersion(def, loadedPlugins, selfId, selfVersion, env);
          if (!installedVersion && def.id !== selfId) {
            cache.set(def.id, computeEntry(def, loadedPlugins, undefined, ts));
            return;
          }
          attempted++;
          const latest = await fetchLatest(def.packageName);
          if (latest !== undefined) succeeded++;
          cache.set(def.id, computeEntry(def, loadedPlugins, latest, ts));
        }),
      );
      if (attempted === 0 || succeeded > 0) {
        lastCheckedAt = ts;
      }
      return cache;
    },

    getSelfStatus(loadedPlugins: ReadonlyArray<LoadedPluginInfo>): PluginUpdateInfo {
      const def = TRIAD_PLUGINS.find((p) => p.id === selfId)!;
      const entry = computeEntry(def, loadedPlugins);
      cache.set(def.id, entry);
      return entry;
    },

    enrichCompanions(
      companions: ReadonlyArray<CompanionPluginStatus>,
      loadedPlugins: ReadonlyArray<LoadedPluginInfo>,
    ): Array<CompanionPluginStatus & { installedVersion?: string; latestVersion?: string; updateAvailable: boolean }> {
      return companions.map((c) => {
        const def = TRIAD_PLUGINS.find((p) => p.id === c.id)!;
        const info = computeEntry(def, loadedPlugins);
        cache.set(def.id, info);
        return {
          ...c,
          ...(info.installedVersion !== undefined ? { installedVersion: info.installedVersion } : {}),
          ...(info.latestVersion !== undefined ? { latestVersion: info.latestVersion } : {}),
          updateAvailable: c.installed && info.updateAvailable,
        };
      });
    },

    async updateTarget(
      target: TriadPluginId | "all",
      loadedPlugins: ReadonlyArray<LoadedPluginInfo>,
    ): Promise<{ ok: boolean; message: string }> {
      const candidates =
        target === "all"
          ? TRIAD_PLUGINS.filter((def) => {
              const info = computeEntry(def, loadedPlugins);
              return info.updateAvailable;
            })
          : TRIAD_PLUGINS.filter((def) => def.id === target);

      if (candidates.length === 0) {
        return {
          ok: true,
          message: target === "all" ? "All installed security plugins are up to date." : `Unknown plugin: ${target}`,
        };
      }

      const updated: string[] = [];
      for (const def of candidates) {
        try {
          await updateFn(def.packageName);
          updatedInSession.add(def.id);
          const current = cache.get(def.id);
          if (current) {
            cache.set(def.id, { ...current, updateAvailable: false });
          }
          updated.push(def.title);
        } catch (error) {
          return formatPluginCliError("update", "update", def.packageName, updated, "Updated", error);
        }
      }

      return {
        ok: true,
        message: `Updated ${updated.join(", ")}. Restart OpenCode to activate.`,
      };
    },
  };
}
