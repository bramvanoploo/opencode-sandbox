import { DEFAULT_CONFIG, type SandboxConfig } from "./config.js";
import { allowsAllDomains } from "./policy.js";
import { isLinuxOrAndroid, type SessionAllowances } from "./sandbox-runtime.js";

export function getAllDomainsWarning(config: SandboxConfig): string | undefined {
  if (config.network?.disabled || !allowsAllDomains(config.network?.allowedDomains)) {
    return undefined;
  }
  return (
    'Network sandbox allows all domains because network.allowedDomains contains "*". ' +
    'Only use this intentionally; remove "*" to restore per-domain prompts.'
  );
}

const hasGlob = (p: string) => /[*?[\]]/.test(p);

/**
 * Linux bwrap silently drops glob allowWrite/denyWrite entries (the runtime
 * only expands read globs). Warn once about user-supplied globs — the built-in
 * defaults are excluded so a stock install stays quiet.
 */
export function getLinuxUnenforcedGlobsWarning(
  config: SandboxConfig,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!isLinuxOrAndroid(platform)) return undefined;
  const userGlobs = (key: "allowWrite" | "denyWrite") => {
    const defaults = new Set(DEFAULT_CONFIG.filesystem?.[key] ?? []);
    return (config.filesystem?.[key] ?? []).filter((p) => hasGlob(p) && !defaults.has(p));
  };
  const parts = (["allowWrite", "denyWrite"] as const)
    .map((key) => ({ key, globs: userGlobs(key) }))
    .filter(({ globs }) => globs.length > 0)
    .map(({ key, globs }) => `filesystem.${key}: ${globs.join(", ")}`);
  if (parts.length === 0) return undefined;
  return (
    "Linux bash sandbox cannot enforce glob path patterns; these are ignored there (use literal paths):\n  " +
    parts.join("\n  ")
  );
}

export function formatSandboxStatus(config: SandboxConfig, enabled: boolean): string {
  if (!enabled) return "Sandbox: disabled";
  const networkLabel = config.network?.disabled
    ? "network disabled"
    : allowsAllDomains(config.network?.allowedDomains)
      ? "all domains"
      : `${config.network?.allowedDomains?.length ?? 0} domains`;
  return `Sandbox: ${networkLabel}, ${config.filesystem?.allowWrite?.length ?? 0} write paths`;
}

export function formatSandboxConfiguration(
  config: SandboxConfig,
  paths: { globalPath: string; projectPath: string },
  allowances: SessionAllowances,
  enabled: boolean,
): string {
  if (!enabled) {
    return [
      "Sandbox is disabled.",
      `  Project config: ${paths.projectPath}`,
      `  Global config:  ${paths.globalPath}`,
      "Use /sandbox-enable (or Alt+S) to enable it for this session.",
    ].join("\n");
  }

  return [
    "Sandbox Configuration",
    `  Project config: ${paths.projectPath}`,
    `  Global config:  ${paths.globalPath}`,
    "",
    "Network (shell + user shell):",
    ...(config.network?.disabled
      ? ["  Disabled (unrestricted network access)"]
      : [
          `  Allowed domains: ${config.network?.allowedDomains?.join(", ") || "(none)"}`,
          ...(allowsAllDomains(config.network?.allowedDomains)
            ? ['  Warning: "*" allows all domains and disables per-domain prompts.']
            : []),
          `  Denied domains:  ${config.network?.deniedDomains?.join(", ") || "(none)"}`,
          ...(config.network?.allowedPorts?.length
            ? [`  Allowed ports:   ${config.network.allowedPorts.join(", ")}`]
            : []),
          ...(allowances.domains.length
            ? [`  Session allowed: ${allowances.domains.join(", ")}`]
            : []),
        ]),
    "",
    "Filesystem (shell + read/write/edit/patch/glob/grep/list tools):",
    `  Deny Read:   ${config.filesystem?.denyRead?.join(", ") || "(none)"}`,
    `  Allow Read:  ${config.filesystem?.allowRead?.join(", ") || "(none)"}`,
    `  Allow Write: ${config.filesystem?.allowWrite?.join(", ") || "(none)"}`,
    `  Deny Write:  ${config.filesystem?.denyWrite?.join(", ") || "(none)"}`,
    ...(allowances.readPaths.length ? [`  Session read:  ${allowances.readPaths.join(", ")}`] : []),
    ...(allowances.writePaths.length
      ? [`  Session write: ${allowances.writePaths.join(", ")}`]
      : []),
    "",
    "Note: ALL reads are prompted unless the path is in allowRead or allowWrite.",
    "Note: allowWrite also grants read access to the same path.",
    "Note: denyRead is not a hard-block — granting a prompt adds to allowRead, overriding denyRead.",
    "Note: denyWrite takes PRECEDENCE over allowWrite and is never prompted.",
  ].join("\n");
}
