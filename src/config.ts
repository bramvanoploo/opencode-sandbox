import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { SandboxRuntimeConfig } from "@carderne/sandbox-runtime";

export type PersistScope = "project" | "global" | "session";

export type SandboxConfig = Omit<SandboxRuntimeConfig, "network" | "filesystem"> & {
  /**
   * When false, the runtime does not deny the built-in mandatory filenames
   * (.gitconfig, .bashrc, .mcp.json, ...) at the working directory root.
   */
  filesystem?: NonNullable<SandboxRuntimeConfig["filesystem"]> & {
    denyMandatoryCwdFiles?: boolean;
  };
  enabled?: boolean;
  sandboxUserShell?: boolean;
  enableAccessRequestTool?: boolean;
  /**
   * Whether to load project-local `.opencode/sandbox.json` overrides.
   * Global-only setting (defaults to `true`).
   */
  loadProjectConfig?: boolean;
  /**
   * Where `"always"` native permission approvals should also be persisted so
   * OS-level shell sandboxing stays in sync with OpenCode tool approvals.
   * Defaults to `"project"`.
   */
  persistAlwaysTo?: PersistScope;
  network?: NonNullable<SandboxRuntimeConfig["network"]> & {
    allowUnauthenticatedSocksProxy?: boolean;
    /** Route ordinary `ssh` commands through the sandbox SOCKS proxy. */
    sshProxy?: boolean;
    /**
     * Disable network sandboxing entirely (no `--unshare-net`, no proxy) while
     * keeping filesystem sandboxing. Opt-in; reduces protection.
     */
    disabled?: boolean;
    /**
     * Allow the current SSH agent socket (`SSH_AUTH_SOCK`) inside the sandbox.
     * Disabled by default.
     */
    allowSSHAgentSocket?: boolean;
  };
};

type NetworkConfig = NonNullable<SandboxConfig["network"]>;
type FilesystemConfig = NonNullable<SandboxConfig["filesystem"]>;

export type SandboxConfigFile = Omit<Partial<SandboxConfig>, "network" | "filesystem"> & {
  network?: Partial<NetworkConfig>;
  filesystem?: Partial<FilesystemConfig>;
};

export const DEFAULT_CONFIG: SandboxConfig = {
  enabled: true,
  sandboxUserShell: true,
  enableAccessRequestTool: false,
  loadProjectConfig: true,
  persistAlwaysTo: "project",
  network: {
    allowUnauthenticatedSocksProxy: process.platform === "darwin",
    sshProxy: true,
    allowedDomains: [
      "npmjs.org",
      "*.npmjs.org",
      "registry.npmjs.org",
      "registry.yarnpkg.com",
      "pypi.org",
      "*.pypi.org",
      "github.com",
      "*.github.com",
      "api.github.com",
      "raw.githubusercontent.com",
    ],
    deniedDomains: [],
  },
  filesystem: {
    denyRead: ["/Users", "/home"],
    allowRead: [".", "~/.config", "~/.local", "Library"],
    allowWrite: [".", "/tmp"],
    denyWrite: [
      ".env",
      ".env.*",
      "*.pem",
      "*.key",
      ".opencode/sandbox.json",
      "opencode.json",
      "opencode.jsonc",
      ".opencode/opencode.json",
      ".opencode/opencode.jsonc",
      "~/.config/opencode/sandbox.json",
      "~/.config/opencode/opencode.json",
      "~/.config/opencode/opencode.jsonc",
    ],
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeObjects(base: SandboxConfig, overrides: SandboxConfigFile): SandboxConfig {
  return {
    ...base,
    ...overrides,
    network: isPlainObject(overrides.network)
      ? ({ ...base.network, ...overrides.network } as NetworkConfig)
      : base.network,
    filesystem: isPlainObject(overrides.filesystem)
      ? ({ ...base.filesystem, ...overrides.filesystem } as FilesystemConfig)
      : base.filesystem,
  };
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return undefined;
  return value;
}

function mergeConfiguredArray(
  fallback: string[] | undefined,
  ...layers: unknown[]
): string[] | undefined {
  const configured = layers.map(stringArray).filter((v): v is string[] => v !== undefined);
  if (configured.length === 0) return fallback;
  return [...new Set(configured.flat())];
}

const NETWORK_ARRAY_KEYS = [
  "allowedDomains",
  "deniedDomains",
  "allowUnixSockets",
  "allowMachLookup",
] as const;

const FILESYSTEM_ARRAY_KEYS = ["denyRead", "allowRead", "allowWrite", "denyWrite"] as const;

function mergeSectionArrays<K extends string>(
  keys: readonly K[],
  fallbackSection: Record<string, unknown> | undefined,
  layers: Array<Record<string, unknown> | undefined>,
  requiredDefaults: ReadonlySet<K>,
): Record<string, string[] | undefined> {
  const result: Record<string, string[] | undefined> = {};
  for (const key of keys) {
    const merged = mergeConfiguredArray(
      stringArray(fallbackSection?.[key]),
      ...layers.map((layer) => layer?.[key]),
    );
    result[key] = requiredDefaults.has(key) ? (merged ?? []) : merged;
  }
  return result;
}

export function mergeConfigLayers(
  defaults: SandboxConfig,
  globalConfig: SandboxConfigFile,
  projectConfig: SandboxConfigFile,
  pluginOptions: SandboxConfigFile = {},
): SandboxConfig {
  const merged = mergeObjects(
    mergeObjects(mergeObjects(defaults, pluginOptions), globalConfig),
    projectConfig,
  );

  return {
    ...merged,
    // Cross-sandbox signals and project-config trust can only be granted globally.
    allowProcessSignals: globalConfig.allowProcessSignals === true,
    loadProjectConfig: globalConfig.loadProjectConfig !== false,
    network: {
      ...merged.network,
      ...mergeSectionArrays(
        NETWORK_ARRAY_KEYS,
        defaults.network as Record<string, unknown>,
        [pluginOptions.network, globalConfig.network, projectConfig.network],
        new Set(["allowedDomains", "deniedDomains"]),
      ),
    } as NetworkConfig,
    filesystem: {
      ...merged.filesystem,
      ...mergeSectionArrays(
        FILESYSTEM_ARRAY_KEYS,
        defaults.filesystem as Record<string, unknown>,
        [pluginOptions.filesystem, globalConfig.filesystem, projectConfig.filesystem],
        new Set(["denyRead", "allowWrite", "denyWrite"]),
      ),
    } as FilesystemConfig,
  };
}

/**
 * Strip `//` line and `/* *\/` block comments while preserving them inside
 * strings, so JSONC config files parse cleanly.
 */
export function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) out += "\n";
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseConfig(configPath: string): SandboxConfigFile {
  const parsed: unknown = JSON.parse(stripJsonComments(readFileSync(configPath, "utf-8")));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("configuration must be a JSON object");
  }
  return parsed as SandboxConfigFile;
}

function readJsonConfig(configPath: string, warn: boolean): SandboxConfigFile {
  if (!existsSync(configPath)) return {};
  try {
    return parseConfig(configPath);
  } catch (error) {
    if (warn) console.error(`[opencode-sandbox] Warning: Could not parse ${configPath}: ${error}`);
    return {};
  }
}

/**
 * Read a config for the purpose of writing it back. If the file exists but
 * cannot be parsed, throw instead of returning `{}` — otherwise a permission
 * grant would silently overwrite the user's existing config.
 */
function readConfigForWrite(configPath: string): SandboxConfigFile {
  if (!existsSync(configPath)) return {};
  try {
    return parseConfig(configPath);
  } catch (error) {
    throw new Error(
      `Refusing to overwrite ${configPath}: existing file could not be parsed (${error}). ` +
        `Fix the file manually, then retry.`,
    );
  }
}

export function getGlobalConfigDir(): string {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR;
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdgConfigHome, "opencode");
}

export function getConfigPaths(cwd: string): { globalPath: string; projectPath: string } {
  return {
    globalPath: join(getGlobalConfigDir(), "sandbox.json"),
    projectPath: join(cwd, ".opencode", "sandbox.json"),
  };
}

export function sanitizePluginOptions(options: Record<string, unknown> | undefined): SandboxConfigFile {
  if (!options || typeof options !== "object" || Array.isArray(options)) return {};
  return options as SandboxConfigFile;
}

export function loadConfig(
  cwd: string,
  pluginOptions?: Record<string, unknown>,
  projectTrustedOverride?: boolean,
): SandboxConfig {
  const { globalPath, projectPath } = getConfigPaths(cwd);
  const globalConfig = readJsonConfig(globalPath, true);
  const allowProject =
    projectTrustedOverride !== undefined
      ? projectTrustedOverride
      : globalConfig.loadProjectConfig !== false;
  const projectConfig = allowProject ? readJsonConfig(projectPath, true) : {};
  return mergeConfigLayers(
    DEFAULT_CONFIG,
    globalConfig,
    projectConfig,
    sanitizePluginOptions(pluginOptions),
  );
}

function writeConfigFile(configPath: string, config: SandboxConfigFile): void {
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.${basename(configPath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tempPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
    renameSync(tempPath, configPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup if temp file creation or rename failed.
    }
    throw error;
  }
}

function appendConfigRule(
  configPath: string,
  section: "network" | "filesystem",
  key: "allowedDomains" | "allowRead" | "allowWrite",
  value: string,
): void {
  const config = readConfigForWrite(configPath);
  const rawSection = config[section];
  const sectionObj: Record<string, unknown> = isPlainObject(rawSection) ? rawSection : {};
  const existing = stringArray(sectionObj[key]) ?? [];
  if (existing.includes(value)) return;

  (config as Record<string, unknown>)[section] = {
    ...sectionObj,
    [key]: [...existing, value],
  };
  writeConfigFile(configPath, config);
}

export function addDomainToConfig(configPath: string, domain: string): void {
  appendConfigRule(configPath, "network", "allowedDomains", domain);
}

export function addReadPathToConfig(configPath: string, pathToAdd: string): void {
  appendConfigRule(configPath, "filesystem", "allowRead", pathToAdd);
}

export function addWritePathToConfig(configPath: string, pathToAdd: string): void {
  appendConfigRule(configPath, "filesystem", "allowWrite", pathToAdd);
}

export function updateConfigSettings(
  configPath: string,
  patch: Partial<Pick<SandboxConfigFile, "enabled" | "sandboxUserShell" | "persistAlwaysTo">>,
): void {
  const config = readConfigForWrite(configPath);
  const next: SandboxConfigFile = { ...config };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.sandboxUserShell !== undefined) next.sandboxUserShell = patch.sandboxUserShell;
  if (patch.persistAlwaysTo !== undefined) next.persistAlwaysTo = patch.persistAlwaysTo;
  writeConfigFile(configPath, next);
}
