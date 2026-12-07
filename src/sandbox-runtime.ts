import type {
  ISandboxManager,
  SandboxAskCallback,
  SandboxRuntimeConfig,
} from "@bramvanoploo/sandbox-runtime";
import { existsSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { MANDATORY_SECURITY_DENY_WRITE, type SandboxConfig } from "./config.js";
import { canonicalizePath, expandPath, hasGlobMeta, resolveGlobPattern } from "./policy.js";

export interface SessionAllowances {
  domains: string[];
  readPaths: string[];
  writePaths: string[];
}

export interface EffectiveAllowances {
  domains: string[];
  readPaths: string[];
  writePaths: string[];
}

export interface RuntimeBuildOptions {
  config: SandboxConfig;
  allowances?: SessionAllowances;
  platform?: NodeJS.Platform;
  baseCwd?: string;
  extraDomains?: Iterable<string>;
  readOnly?: boolean;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function resolveSshAgentSocketPath(sshAuthSock: string | undefined): string | undefined {
  if (!sshAuthSock) return undefined;
  try {
    const resolved = realpathSync(sshAuthSock);
    return statSync(resolved).isSocket() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function resolveUnixSockets(config: SandboxConfig): string[] | undefined {
  const sockets = [...(config.network?.allowUnixSockets ?? [])];
  if (config.network?.allowSSHAgentSocket) {
    const agentSocket = resolveSshAgentSocketPath(process.env.SSH_AUTH_SOCK);
    if (agentSocket) sockets.push(agentSocket);
  }
  if (sockets.length === 0) return config.network?.allowUnixSockets;
  return unique(sockets);
}

const canonicalizeFilesystemPatterns = (paths: string[], baseCwd?: string) =>
  unique(
    paths.flatMap((path) => {
      if (hasGlobMeta(path)) return resolveGlobPattern(path, baseCwd);
      return [expandPath(path, baseCwd), canonicalizePath(path, baseCwd)];
    }),
  );

export const isLinuxOrAndroid = (platform: NodeJS.Platform): boolean =>
  platform === "linux" || platform === "android";

export function supportsSandboxPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || isLinuxOrAndroid(platform);
}

function sandboxRuntimeReadPaths(platform: NodeJS.Platform): string[] {
  if (!isLinuxOrAndroid(platform)) return [];

  // apply-seccomp executes inside the Bubblewrap namespace, so broad rules
  // such as denyRead: ["/home"] must not hide the runtime's bundled helper.
  const runtimeEntryUrl = import.meta.resolve("@bramvanoploo/sandbox-runtime");
  return [fileURLToPath(new URL("../vendor/seccomp", runtimeEntryUrl))];
}

export function resolveAllowances(
  config: SandboxConfig,
  allowances?: SessionAllowances,
  extraDomains?: Iterable<string>,
): EffectiveAllowances {
  const writePaths = unique([
    ...(config.filesystem?.allowWrite ?? []),
    ...(allowances?.writePaths ?? []),
  ]);

  return {
    domains: unique([
      ...(config.network?.allowedDomains ?? []),
      ...(allowances?.domains ?? []),
      ...(extraDomains ? [...extraDomains] : []),
    ]),
    readPaths: unique([
      ...(config.filesystem?.allowRead ?? []),
      ...(allowances?.readPaths ?? []),
      ...writePaths,
    ]),
    writePaths,
  };
}

export function buildRuntimeConfig({
  config,
  allowances,
  platform = process.platform,
  baseCwd = process.cwd(),
  extraDomains,
  readOnly = false,
}: RuntimeBuildOptions): SandboxRuntimeConfig {
  const effective = resolveAllowances(config, allowances, extraDomains);

  const {
    disabled: networkDisabled,
    allowedDomains: _allowedDomains,
    allowedPorts,
    allowSSHAgentSocket: _allowSSHAgentSocket,
    sshProxy: _sshProxy,
    ...networkConfig
  } = config.network ?? {};

  // When allowedPorts is configured, delegate domain+port filtering to sandboxAskCallback
  // by leaving runtime allowedDomains empty (deniedDomains still blocks first).
  const enforcePorts = !networkDisabled && (allowedPorts?.length ?? 0) > 0;

  return {
    network: {
      ...networkConfig,
      ...(enforcePorts ? { strictAllowlist: false } : {}),
      ...(networkDisabled ? {} : { allowedDomains: enforcePorts ? [] : effective.domains }),
      deniedDomains: config.network?.deniedDomains ?? [],
      allowUnixSockets: resolveUnixSockets(config),
    } as SandboxRuntimeConfig["network"],
    filesystem: {
      disabled: readOnly ? false : config.filesystem?.disabled,
      denyRead: canonicalizeFilesystemPatterns(config.filesystem?.denyRead ?? [], baseCwd),
      allowRead: canonicalizeFilesystemPatterns(
        [...effective.readPaths, ...sandboxRuntimeReadPaths(platform)],
        baseCwd,
      ),
      allowWrite: readOnly
        ? []
        : canonicalizeFilesystemPatterns(effective.writePaths, baseCwd),
      denyWrite: canonicalizeFilesystemPatterns(
        [
          ...(config.filesystem?.denyWrite ?? []),
          ...(config.filesystem?.denyMandatoryCwdFiles !== false
            ? MANDATORY_SECURITY_DENY_WRITE
            : []),
        ],
        baseCwd,
      ),
      denyMandatoryCwdFiles: config.filesystem?.denyMandatoryCwdFiles,
    } as SandboxRuntimeConfig["filesystem"],
    ignoreViolations: config.ignoreViolations,
    credentials: config.credentials,
    enableWeakerNestedSandbox: config.enableWeakerNestedSandbox,
    allowBrowserProcess: config.allowBrowserProcess,
    allowProcessSignals: config.allowProcessSignals,
    allowPty: config.allowPty,
    // Opt-in only: the runtime's weaker mode re-exposes trustd/configd (a
    // documented exfil vector); strong isolation is the safe default.
    enableWeakerNetworkIsolation: config.enableWeakerNetworkIsolation ?? false,
    allowAppleEvents: config.allowAppleEvents,
  };
}

export async function initializeSandbox(
  manager: ISandboxManager,
  options: RuntimeBuildOptions,
  askCallback?: SandboxAskCallback,
): Promise<void> {
  await manager.initialize(buildRuntimeConfig(options), askCallback);
}

export function updateSandboxConfig(
  manager: ISandboxManager,
  options: RuntimeBuildOptions,
): void {
  manager.updateConfig(buildRuntimeConfig(options));
}

export function supportsNodeEnvProxy(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  return (major === 22 && minor >= 21) || major >= 24;
}

/** Drop session-only grants in place, so a later re-enable starts clean. */
export function clearSessionAllowances(allowances: SessionAllowances): void {
  allowances.domains.length = 0;
  allowances.readPaths.length = 0;
  allowances.writePaths.length = 0;
}

const isPosixShell = (shellPath?: string): boolean =>
  !shellPath || /(?:^|\/)(?:sh|bash|zsh|dash|ksh|ash)$/.test(shellPath);

export async function wrapShellCommand(
  manager: ISandboxManager,
  command: string,
  cwd: string,
  shellPath?: string,
  sshProxy = true,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (!existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  const socksProxyPort = sshProxy ? manager.getSocksProxyPort() : undefined;
  const validSocksPort =
    typeof socksProxyPort === "number" &&
    Number.isInteger(socksProxyPort) &&
    socksProxyPort >= 1 &&
    socksProxyPort <= 65535
      ? socksProxyPort
      : undefined;
  const sshProxyCommand =
    platform === "darwin" && validSocksPort !== undefined && isPosixShell(shellPath)
      ? `ssh() { /usr/bin/ssh -o 'ProxyCommand=/usr/bin/nc -X 5 -x localhost:${validSocksPort} %h %p' "$@"; }; `
      : "";
  return manager.wrapWithSandbox(`${sshProxyCommand}${command}`, shellPath);
}
