import { type SandboxConfig } from "./config.js";
import { allowsAllDomains, hasGlobMeta } from "./policy.js";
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

/**
 * Linux bwrap silently drops glob allowWrite/denyWrite entries (the runtime
 * only expands read globs). Warn about every glob in effect, built-in
 * defaults included: the stock denyWrite globs (.env.*, *.pem, *.key) are
 * unenforced on Linux and must not be hidden from the user.
 */
const getGlobs = (config: SandboxConfig, key: "allowWrite" | "denyWrite") =>
  (config.filesystem?.[key] ?? []).filter(hasGlobMeta);

export function getLinuxUnenforcedGlobsWarning(
  config: SandboxConfig,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!isLinuxOrAndroid(platform)) return undefined;
  const parts = (["allowWrite", "denyWrite"] as const)
    .map((key) => ({ key, globs: getGlobs(config, key) }))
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
    "Note: denyRead is a hard-block inside allowed paths when more specific than allowRead; outside allowed paths, reads still prompt.",
    "Note: denyWrite takes PRECEDENCE over allowWrite and is never prompted.",
  ].join("\n");
}
