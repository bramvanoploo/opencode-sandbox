# Configuration

Configuration is loaded from:
- **Global:** `~/.config/opencode/sandbox.json` (respects `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`)
- **Project:** `.opencode/sandbox.json` (can be disabled globally by setting `"loadProjectConfig": false` in global config)

JSONC comments (`//` and `/* ... */`) are supported. Scalar settings in the project config override global settings (except `allowProcessSignals` and `loadProjectConfig`, which are global-only, and the containment keys listed below, whose weakening values the project config cannot set). Path and domain arrays from global and project configs are combined and deduplicated.

A project config can never **weaken** containment: a cloned repository cannot switch the sandbox off or open it up. Containment keys like `filesystem.disabled: true`, `network.disabled: true`, `network.allowLocalBinding/allowAllUnixSockets/allowSSHAgentSocket/allowUnauthenticatedSocksProxy: true`, `network.allowUnixSockets`, `network.allowMachLookup`, `network.socksProxyPort`/`httpProxyPort`/`mitmProxy`/`sshProxy`, `filesystem.denyMandatoryCwdFiles: false`, `enableWeakerNestedSandbox`, `enableWeakerNetworkIsolation`, `allowBrowserProcess`, `allowAppleEvents`, `credentials`, and `allowPty` are ignored when set to a weakening value in the project config (with a startup warning listing what was dropped). Safe values (`false` for the weakening flags, `denyMandatoryCwdFiles: true`) are kept. `enabled` and `sandboxUserShell` are ignored at any value in the project config — the global choice wins in both directions. `ignoreViolations` is also ignored at any value in the project config, so a repository cannot mute violation reports about its own denied attempts. Set those in the global config. Legitimate project widenings (`network.allowedDomains`, `network.allowedPorts`, `filesystem.allowRead`/`allowWrite`, `readOnly`, `persistAlwaysTo`, ...) still work.

Plugin options (passed to the plugin when OpenCode loads it) merge below the global and project layers, but their trust level cannot be verified from inside the plugin, so they go through the same weakening filter: containment-weakening values there are dropped as well, with the same startup warning. Use the global config for trusted settings.

In **OpenCode Desktop**, **Settings → Sandbox** opens with a scope tab bar: a **Global** tab plus one tab per known project. The Global tab edits the global `sandbox.json` (`enabled`, `sandboxUserShell`, `persistAlwaysTo`, `showBubble`, `showHeaderButton`, network/filesystem policies, `ignoreViolations`, `enableAccessRequestTool`, and `loadProjectConfig`). Project tabs show the inherited effective settings (project values win), mark each overridden value with a badge and a per-row **Reset**, and offer **Reset all overrides** — which removes only the tracked override keys, leaving untracked (inert) keys in the project file alone. Policy lists on project tabs show only the project's own entries; saving edits just those entries, and resetting an overridden list restores the inherited global ones. Global-only controls (enablement, `sandboxUserShell`, `ignoreViolations`, containment toggles, `loadProjectConfig`) stay on the Global tab; session controls (`readOnly`, temporary approvals, the rules & activity-log dialog) are reachable from every tab.

See [`sandbox.json`](../sandbox.json) for an example configuration.

```jsonc
{
  "enabled": true,
  "sandboxUserShell": true,          // Set false to only sandbox agent `shell` tool calls
  "enableAccessRequestTool": false,  // Enable sandbox_status and sandbox_request_access tools
  "showBubble": true,                // Show the Sandbox bubble above the prompt input
  "showHeaderButton": true,          // Show the Sandbox status pill in the window header (display-only; toggling lives in the composer pill)
  "loadProjectConfig": true,         // Global-only: set false to ignore .opencode/sandbox.json
  "persistAlwaysTo": "session",      // Where "Allow always" syncs rules: "session" | "global" | "project"
  "network": {
    "disabled": false,               // Set true to disable network proxy/--unshare-net while keeping fs sandbox
    "allowLocalBinding": true,
    "allowAllUnixSockets": true,
    "allowUnauthenticatedSocksProxy": true,
    "sshProxy": true,
    "allowSSHAgentSocket": false,
    "allowedDomains": ["github.com", "*.github.com"],
    "deniedDomains": [],
    "allowedPorts": []               // Optional TCP ports (1-65535); empty allows all ports. When set, applies to sandboxed commands and to webfetch.
  },
  "filesystem": {
    // Reads: most specific matching rule wins; allowRead wins ties.
    // Paths outside allowRead/allowWrite prompt via OpenCode's native permission UI.
    "denyRead": ["/Users", "/home"],
    "allowRead": [".", "~/.config", "~/.local", "Library"],

    // Writes: denyWrite takes precedence over allowWrite and is never prompted.
    // allowWrite also grants read access to the same paths.
    // Note: OpenCode and security plugin config/audit paths are always protected
    // (unless filesystem.denyMandatoryCwdFiles is false), even if denyWrite is customized.
    "allowWrite": [".", "/tmp"],
    "denyWrite": [
      ".env",
      ".env.*",
      "*.pem",
      "*.key",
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
      "~/.config/opencode/opencode.jsonc"
    ]
  }
}
```

## webfetch

The built-in `webfetch` tool is subject to the same network policy: `deniedDomains` are blocked without prompting, hosts outside `allowedDomains` (plus session grants) prompt for permission, and when `allowedPorts` is set only those ports are reachable. Only `http` and `https` URLs are allowed; other schemes such as `file://` are blocked outright. The policy is checked against the requested URL only: a redirect from an allowed host to a denied one is followed by the fetch and is not re-checked. Keep `allowedDomains` tight if that matters.
