import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { SandboxRuntimeConfig } from "@bramvanoploo/sandbox-runtime";
import { parseAllowedPorts } from "./rpc.js";

export { parseAllowedPorts };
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
  showBubble?: boolean;
  showHeaderButton?: boolean;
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
    /**
     * Restrict outbound proxy connections to these destination TCP ports (1-65535).
     * When omitted or empty, all ports are allowed.
     */
    allowedPorts?: number[];
  };
};

type NetworkConfig = NonNullable<SandboxConfig["network"]>;
type FilesystemConfig = NonNullable<SandboxConfig["filesystem"]>;

export type SandboxConfigFile = Omit<Partial<SandboxConfig>, "network" | "filesystem"> & {
  network?: Partial<NetworkConfig>;
  filesystem?: Partial<FilesystemConfig>;
};

export const MANDATORY_SECURITY_DENY_WRITE: readonly string[] = [
  ".opencode/sandbox.json",
  ".opencode/leak-guard.json",
  ".opencode/mcp-sandbox.json",
  "opencode.json",
  "opencode.jsonc",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
  "~/.config/opencode/sandbox.json",
  "~/.config/opencode/sandbox-audit.jsonl",
  "~/.config/opencode/sandbox-audit.jsonl.1",
  "~/.config/opencode/leak-guard.json",
  "~/.config/opencode/leak-guard-audit.jsonl",
  "~/.config/opencode/leak-guard-audit.jsonl.1",
  "~/.config/opencode/mcp-sandbox.json",
  "~/.config/opencode/opencode.json",
  "~/.config/opencode/opencode.jsonc",
];

export const DEFAULT_CONFIG: SandboxConfig = {
  enabled: true,
  sandboxUserShell: true,
  enableAccessRequestTool: false,
  showBubble: true,
  showHeaderButton: true,
  loadProjectConfig: true,
  persistAlwaysTo: "session",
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
      ...MANDATORY_SECURITY_DENY_WRITE,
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

function mergeConfiguredPorts(
  fallback: number[] | undefined,
  ...layers: unknown[]
): number[] | undefined {
  const configured = layers.map(parseAllowedPorts).filter((v): v is number[] => v !== undefined);
  if (configured.length === 0) return fallback;
  return [...new Set(configured.flat())];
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

/**
 * Settings a project `.opencode/sandbox.json` may never set to a value that
 * weakens containment (a cloned repo must not be able to switch the sandbox
 * off, open sockets, or repoint the proxy/binaries), nor `ignoreViolations`
 * at any value (a repo must not be able to mute violation reports about its
 * own denied attempts). Widenings a project may still request (allowedDomains,
 * allowedPorts, allowRead, allowWrite, readOnly, persistAlwaysTo, ...) are
 * left untouched.
 */
const PROJECT_SAFETY_OVERRIDES = {
  top: [
    "enabled",
    "sandboxUserShell",
    "credentials",
    "allowPty",
    "enableWeakerNestedSandbox",
    "enableWeakerNetworkIsolation",
    "allowBrowserProcess",
    "allowAppleEvents",
    "ignoreViolations",
    "seccomp",
    "bwrapPath",
    "socatPath",
    "windows",
  ],
  network: [
    "disabled",
    "allowLocalBinding",
    "allowAllUnixSockets",
    "allowUnixSockets",
    "allowSSHAgentSocket",
    "allowUnauthenticatedSocksProxy",
    "allowMachLookup",
    "httpProxyPort",
    "socksProxyPort",
    "mitmProxy",
    "sshProxy",
    "parentProxy",
    "tlsTerminate",
    "filterRequest",
    "strictAllowlist",
  ],
  filesystem: ["disabled", "denyMandatoryCwdFiles"],
} as const;

/**
 * Safe values that a project config may still set (the listed value is kept);
 * every other value of a safety key is dropped. Keys without a list (e.g.
 * `allowUnixSockets`, `mitmProxy`, `credentials`, `allowPty`) are dropped at
 * any value because no value of them is safe from an untrusted project.
 * `enabled`/`sandboxUserShell` have no list either: the user's global choice
 * wins, so a project may not flip them in either direction.
 */
const PROJECT_SAFETY_VALUE_RULES: Record<string, unknown[] | undefined> = {
  denyMandatoryCwdFiles: [true],
  disabled: [false],
  allowLocalBinding: [false],
  allowAllUnixSockets: [false],
  allowSSHAgentSocket: [false],
  allowUnauthenticatedSocksProxy: [false],
  enableWeakerNestedSandbox: [false],
  enableWeakerNetworkIsolation: [false],
  allowBrowserProcess: [false],
  allowAppleEvents: [false],
  strictAllowlist: [true],
};

/**
 * Flat settings keys the project config layer cannot honor: the first three
 * are pruned from the top level, the network/filesystem ones pruned from
 * their sections (PROJECT_SAFETY_OVERRIDES), and `loadProjectConfig` is
 * pinned global-only in mergeConfigLayers. Saving any of them with
 * project scope would silently do nothing, so callers persist globally.
 */
const PROJECT_IGNORED_SETTINGS = [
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
] as const;

/** True when a settings patch contains a key the project layer ignores. */
export function hasProjectIgnoredSetting(patch: Record<string, unknown>): boolean {
  return PROJECT_IGNORED_SETTINGS.some((key) => patch[key] !== undefined);
}

function pushUnique(list: string[], key: string): void {
  if (!list.includes(key)) list.push(key);
}

/**
 * Remove containment-weakening entries from an untrusted config layer and
 * report what was dropped, so a malicious or careless config cannot silently
 * disable the sandbox. Used for the project config layer and for plugin
 * options (whose trust level the plugin cannot verify); `source` labels the
 * dropped keys in the report.
 */
export function pruneProjectSafetyOverrides(
  projectConfig: SandboxConfigFile,
  source = "project",
): {
  pruned: SandboxConfigFile;
  ignored: string[];
} {
  const ignored: string[] = [];
  const pruned: Record<string, unknown> = { ...projectConfig };
  const pruneKeys = (
    target: Record<string, unknown>,
    keys: readonly string[],
    prefix: string,
  ): void => {
    for (const key of keys) {
      if (!(key in target)) continue;
      const allowedValues = PROJECT_SAFETY_VALUE_RULES[key];
      if (allowedValues && allowedValues.includes(target[key] as boolean)) continue;
      delete target[key];
      ignored.push(`${source} ${prefix}${key}`);
    }
  };
  pruneKeys(pruned, PROJECT_SAFETY_OVERRIDES.top, "");
  for (const section of ["network", "filesystem"] as const) {
    const raw = projectConfig[section];
    if (!isPlainObject(raw)) continue;
    const copy: Record<string, unknown> = { ...raw } as Record<string, unknown>;
    pruneKeys(copy, PROJECT_SAFETY_OVERRIDES[section], `${section}.`);
    pruned[section] = copy;
  }
  return { pruned: pruned as SandboxConfigFile, ignored };
}

export function mergeConfigLayers(
  defaults: SandboxConfig,
  globalConfig: SandboxConfigFile,
  rawProjectConfig: SandboxConfigFile,
  pluginOptions: SandboxConfigFile = {},
  ignoredSafetyOverrides?: string[],
): SandboxConfig {
  const { pruned: projectConfig, ignored } = pruneProjectSafetyOverrides(rawProjectConfig);
  // getConfig() runs on every tool event; dedupe so the report list cannot
  // grow without bound over the life of the process.
  if (ignoredSafetyOverrides) {
    for (const key of ignored) pushUnique(ignoredSafetyOverrides, key);
  }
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
      allowedPorts: mergeConfiguredPorts(
        defaults.network?.allowedPorts,
        pluginOptions.network?.allowedPorts,
        globalConfig.network?.allowedPorts,
        projectConfig.network?.allowedPorts,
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
      let newlines = 0;
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") newlines++;
        i++;
      }
      i++;
      // Keep the line structure so error positions still match the source.
      out += "\n".repeat(newlines);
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

// getConfig() re-reads on every tool call; report each distinct parse failure once.
const MAX_REPORTED_ISSUES = 256;
const reportedConfigIssues = new Set<string>();

function readJsonConfigStatus(
  configPath: string,
  warn: boolean,
  issues?: string[],
): { config: SandboxConfigFile; failed: boolean } {
  if (!existsSync(configPath)) return { config: {}, failed: false };
  try {
    return { config: parseConfig(configPath), failed: false };
  } catch (error) {
    if (!warn) return { config: {}, failed: true };
    const issue = `Could not parse ${configPath}: ${
      error instanceof Error ? error.message : String(error)
    }`;
    if (reportedConfigIssues.has(issue)) return { config: {}, failed: true };
    if (reportedConfigIssues.size >= MAX_REPORTED_ISSUES) reportedConfigIssues.clear();
    reportedConfigIssues.add(issue);
    console.error(`[opencode-sandbox] Warning: ${issue}`);
    issues?.push(issue);
    return { config: {}, failed: true };
  }
}

export function readConfigLayer(configPath: string): SandboxConfigFile {
  return readJsonConfigStatus(configPath, false).config;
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

function getGlobalConfigDir(): string {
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

/**
 * Plugin options arrive via `ctx.options` and merge below the global and
 * project layers, but the plugin cannot verify how OpenCode sourced them
 * (a repo-controllable config could reach this channel). Run them through
 * the same weakening filter as project configs so a weakening value can
 * never take effect here; dropped keys are reported like project drops.
 * Legitimate settings belong in the global sandbox.json, which is not pruned.
 */
export function sanitizePluginOptions(
  options: Record<string, unknown> | undefined,
): { config: SandboxConfigFile; ignored: string[] } {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return { config: {}, ignored: [] };
  }
  const { pruned, ignored } = pruneProjectSafetyOverrides(
    options as SandboxConfigFile,
    "plugin options",
  );
  return { config: pruned, ignored };
}

interface CachedConfigEntry {
  sig: string;
  pluginOptions: Record<string, unknown> | undefined;
  config: SandboxConfig;
  ignored: string[];
}

const MAX_CONFIG_CACHE_ENTRIES = 16;
const configCache = new Map<string, CachedConfigEntry>();

function fileStatSignature(filePath: string): string {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return "missing";
  }
}

export function loadConfig(
  cwd: string,
  pluginOptions?: Record<string, unknown>,
  ignoredSafetyOverrides?: string[],
  configIssues?: string[],
): SandboxConfig {
  const { globalPath, projectPath } = getConfigPaths(cwd);
  const cacheKey = `${globalPath}\0${projectPath}`;
  const sig = `${fileStatSignature(globalPath)}|${fileStatSignature(projectPath)}`;
  const cached = configCache.get(cacheKey);
  if (cached && cached.sig === sig && cached.pluginOptions === pluginOptions) {
    if (ignoredSafetyOverrides) {
      for (const key of cached.ignored) pushUnique(ignoredSafetyOverrides, key);
    }
    return cached.config;
  }

  const globalResult = readJsonConfigStatus(globalPath, true, configIssues);
  const globalConfig = globalResult.config;
  const allowProject = !globalResult.failed && globalConfig.loadProjectConfig !== false;
  const projectConfig = allowProject
    ? readJsonConfigStatus(projectPath, true, configIssues).config
    : {};
  const { config: pluginConfig, ignored: pluginIgnored } = sanitizePluginOptions(pluginOptions);
  const entryIgnored = [...pluginIgnored];
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    globalConfig,
    projectConfig,
    pluginConfig,
    entryIgnored,
  );
  if (globalResult.failed) {
    // Fail closed when global config is unparseable so global restrictions are not silently weakened.
    merged.loadProjectConfig = false;
    if (merged.network) merged.network.allowedDomains = [];
    if (merged.filesystem) merged.filesystem.allowWrite = [];
  }
  if (ignoredSafetyOverrides) {
    for (const key of entryIgnored) pushUnique(ignoredSafetyOverrides, key);
  }
  if (!configCache.has(cacheKey) && configCache.size >= MAX_CONFIG_CACHE_ENTRIES) {
    const oldest = configCache.keys().next().value;
    if (oldest !== undefined) configCache.delete(oldest);
  }
  configCache.delete(cacheKey);
  configCache.set(cacheKey, { sig, pluginOptions, config: merged, ignored: entryIgnored });
  return merged;
}

function writeConfigFile(configPath: string, config: SandboxConfigFile): void {
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.${basename(configPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, JSON.stringify(config, null, 2) + "\n", {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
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

// shortcut: withConfigLock is synchronous because public config writers are synchronous;
// only blocks the event loop when two OS processes contend on the same sandbox.json at once.
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Serialize read-modify-write cycles across processes: a permission granted
 * in another OpenCode instance writes the same sandbox.json. mkdir is the
 * atomic claim; a lock older than 30s is assumed abandoned by a dead writer.
 */
function withConfigLock<T>(configPath: string, fn: () => T): T {
  mkdirSync(dirname(configPath), { recursive: true });
  const lockPath = `${configPath}.lock`;
  const deadline = Date.now() + 5_000;
  let lockIno: number | undefined;
  for (;;) {
    try {
      mkdirSync(lockPath);
      try {
        lockIno = lstatSync(lockPath).ino;
      } catch {
        lockIno = undefined;
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let st;
      try {
        st = lstatSync(lockPath);
      } catch {
        continue; // Vanished between the failed mkdir and the lstat; retry now.
      }
      if (Date.now() - st.mtimeMs > 30_000) {
        const staleTmp = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
        try {
          // shortcut: lstatSync + renameSync on mkdir locks has a sub-ms TOCTOU window if replaced in between.
          if (lstatSync(lockPath).ino === st.ino) {
            renameSync(lockPath, staleTmp);
            rmSync(staleTmp, { recursive: true, force: true });
          }
        } catch {
          // Another process stole or removed it first; keep waiting.
        }
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for config lock: ${lockPath}`);
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (lockIno === undefined || lstatSync(lockPath).ino === lockIno) {
        rmSync(lockPath, { recursive: true, force: true });
      }
    } catch {
      // Already gone.
    }
  }
}

function appendConfigRule(
  configPath: string,
  section: "network" | "filesystem",
  key: "allowedDomains" | "allowRead" | "allowWrite",
  value: string,
): void {
  withConfigLock(configPath, () => {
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
  });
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

export interface ConfigSettingsPatch {
  enabled?: boolean;
  sandboxUserShell?: boolean;
  enableAccessRequestTool?: boolean;
  showBubble?: boolean;
  showHeaderButton?: boolean;
  loadProjectConfig?: boolean;
  persistAlwaysTo?: PersistScope;
  networkDisabled?: boolean;
  allowLocalBinding?: boolean;
  allowAllUnixSockets?: boolean;
  allowSSHAgentSocket?: boolean;
  sshProxy?: boolean;
  filesystemDisabled?: boolean;
  denyMandatoryCwdFiles?: boolean;
  allowedDomains?: string[];
  deniedDomains?: string[];
  allowedPorts?: number[];
  allowUnixSockets?: string[];
  allowRead?: string[];
  denyRead?: string[];
  allowWrite?: string[];
  denyWrite?: string[];
  ignoreViolations?: Record<string, string[]>;
}

export function updateConfigSettings(configPath: string, patch: ConfigSettingsPatch): void {
  withConfigLock(configPath, () => updateConfigSettingsUnlocked(configPath, patch));
}

const TOP_LEVEL_PATCH_KEYS = [
  "enabled",
  "sandboxUserShell",
  "enableAccessRequestTool",
  "showBubble",
  "showHeaderButton",
  "loadProjectConfig",
  "persistAlwaysTo",
  "ignoreViolations",
] as const satisfies ReadonlyArray<keyof ConfigSettingsPatch & keyof SandboxConfigFile>;

function updateConfigSettingsUnlocked(configPath: string, patch: ConfigSettingsPatch): void {
  const config = readConfigForWrite(configPath);
  const next: SandboxConfigFile = { ...config };
  for (const key of TOP_LEVEL_PATCH_KEYS) {
    if (patch[key] !== undefined) {
      (next as Record<string, unknown>)[key] = patch[key];
    }
  }

  const hasNetworkPatch =
    patch.networkDisabled !== undefined ||
    patch.allowLocalBinding !== undefined ||
    patch.allowAllUnixSockets !== undefined ||
    patch.allowSSHAgentSocket !== undefined ||
    patch.sshProxy !== undefined ||
    patch.allowedDomains !== undefined ||
    patch.deniedDomains !== undefined ||
    patch.allowedPorts !== undefined ||
    patch.allowUnixSockets !== undefined;

  if (hasNetworkPatch) {
    const net = isPlainObject(config.network) ? { ...config.network } : {};
    if (patch.networkDisabled !== undefined) net.disabled = patch.networkDisabled;
    if (patch.allowLocalBinding !== undefined) net.allowLocalBinding = patch.allowLocalBinding;
    if (patch.allowAllUnixSockets !== undefined) net.allowAllUnixSockets = patch.allowAllUnixSockets;
    if (patch.allowSSHAgentSocket !== undefined) net.allowSSHAgentSocket = patch.allowSSHAgentSocket;
    if (patch.sshProxy !== undefined) net.sshProxy = patch.sshProxy;
    if (patch.allowedDomains !== undefined) net.allowedDomains = patch.allowedDomains;
    if (patch.deniedDomains !== undefined) net.deniedDomains = patch.deniedDomains;
    if (patch.allowedPorts !== undefined) net.allowedPorts = patch.allowedPorts;
    if (patch.allowUnixSockets !== undefined) net.allowUnixSockets = patch.allowUnixSockets;
    next.network = net as SandboxConfigFile["network"];
  }

  const hasFilesystemPatch =
    patch.filesystemDisabled !== undefined ||
    patch.denyMandatoryCwdFiles !== undefined ||
    patch.allowRead !== undefined ||
    patch.denyRead !== undefined ||
    patch.allowWrite !== undefined ||
    patch.denyWrite !== undefined;

  if (hasFilesystemPatch) {
    const fs = isPlainObject(config.filesystem) ? { ...config.filesystem } : {};
    if (patch.filesystemDisabled !== undefined) fs.disabled = patch.filesystemDisabled;
    if (patch.denyMandatoryCwdFiles !== undefined) {
      fs.denyMandatoryCwdFiles = patch.denyMandatoryCwdFiles;
    }
    if (patch.allowRead !== undefined) fs.allowRead = patch.allowRead;
    if (patch.denyRead !== undefined) fs.denyRead = patch.denyRead;
    if (patch.allowWrite !== undefined) fs.allowWrite = patch.allowWrite;
    if (patch.denyWrite !== undefined) fs.denyWrite = patch.denyWrite;
    next.filesystem = fs as SandboxConfigFile["filesystem"];
  }

  writeConfigFile(configPath, next);
}

const PROJECT_OVERRIDE_TOP_KEYS = [
  "enableAccessRequestTool",
  "showBubble",
  "showHeaderButton",
  "persistAlwaysTo",
] as const;

const PROJECT_OVERRIDE_NETWORK_KEYS = [
  "allowedDomains",
  "deniedDomains",
  "allowedPorts",
] as const;

const PROJECT_OVERRIDE_FILESYSTEM_KEYS = [
  "allowRead",
  "denyRead",
  "allowWrite",
  "denyWrite",
] as const;

/** Return flat settings snapshot keys explicitly set in a project config layer. */
export function getProjectOverrideKeys(rawProjectConfig: SandboxConfigFile): string[] {
  const { pruned } = pruneProjectSafetyOverrides(rawProjectConfig);
  const keys: string[] = [];
  for (const key of PROJECT_OVERRIDE_TOP_KEYS) {
    if (pruned[key] !== undefined) keys.push(key);
  }
  if (isPlainObject(pruned.network)) {
    for (const key of PROJECT_OVERRIDE_NETWORK_KEYS) {
      if (pruned.network[key] !== undefined) keys.push(key);
    }
  }
  if (isPlainObject(pruned.filesystem)) {
    for (const key of PROJECT_OVERRIDE_FILESYSTEM_KEYS) {
      if (pruned.filesystem[key] !== undefined) keys.push(key);
    }
  }
  return keys;
}

/** Return the project-owned policy lists (pruned layer) so GUI editors never rewrite merged global entries. */
export function getProjectRules(rawProjectConfig: SandboxConfigFile) {
  const { pruned } = pruneProjectSafetyOverrides(rawProjectConfig);
  const net = isPlainObject(pruned.network) ? pruned.network : {};
  const fs = isPlainObject(pruned.filesystem) ? pruned.filesystem : {};
  return {
    allowedDomains: stringArray(net.allowedDomains) ?? [],
    deniedDomains: stringArray(net.deniedDomains) ?? [],
    allowedPorts: parseAllowedPorts(net.allowedPorts) ?? [],
    allowRead: stringArray(fs.allowRead) ?? [],
    denyRead: stringArray(fs.denyRead) ?? [],
    allowWrite: stringArray(fs.allowWrite) ?? [],
    denyWrite: stringArray(fs.denyWrite) ?? [],
  };
}

/** Remove specific settings keys from a config file. */
export function resetConfigSettings(configPath: string, keys: readonly string[]): void {
  withConfigLock(configPath, () => {
    if (!existsSync(configPath)) return;
    const config = readConfigForWrite(configPath);
    const next: SandboxConfigFile = { ...config };
    const net = isPlainObject(config.network) ? { ...config.network } : undefined;
    const fs = isPlainObject(config.filesystem) ? { ...config.filesystem } : undefined;

    for (const key of keys) {
      if (key in next) {
        delete (next as Record<string, unknown>)[key];
      }
      if (net && key in net) {
        delete (net as Record<string, unknown>)[key];
      }
      if (fs && key in fs) {
        delete (fs as Record<string, unknown>)[key];
      }
    }

    if (net) {
      if (Object.keys(net).length === 0) delete next.network;
      else next.network = net as SandboxConfigFile["network"];
    }
    if (fs) {
      if (Object.keys(fs).length === 0) delete next.filesystem;
      else next.filesystem = fs as SandboxConfigFile["filesystem"];
    }

    writeConfigFile(configPath, next);
  });
}
