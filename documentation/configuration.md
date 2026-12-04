# Configuration

Configuration is loaded from:
- **Global:** `~/.config/opencode/sandbox.json` (respects `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`)
- **Project:** `.opencode/sandbox.json` (can be disabled globally by setting `"loadProjectConfig": false` in global config)

JSONC comments (`//` and `/* ... */`) are supported. Scalar settings in the project config override global settings (except `allowProcessSignals` and `loadProjectConfig`, which are global-only). Path and domain arrays from global and project configs are combined and deduplicated.

In **OpenCode Desktop**, you can also view active rules and toggle `enabled`, `readOnly`, `sandboxUserShell`, and `persistAlwaysTo` under **Settings → Sandbox** (choosing whether to save to project or global config).

See [`sandbox.json`](../sandbox.json) for an example configuration.

```jsonc
{
  "enabled": true,
  "sandboxUserShell": true,          // Set false to only sandbox agent `shell` tool calls
  "enableAccessRequestTool": false,  // Enable sandbox_status and sandbox_request_access tools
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
    "allowedPorts": []               // Optional TCP ports (1-65535); empty allows all ports
  },
  "filesystem": {
    // Reads: most specific matching rule wins; allowRead wins ties.
    // Paths outside allowRead/allowWrite prompt via OpenCode's native permission UI.
    "denyRead": ["/Users", "/home"],
    "allowRead": [".", "~/.config", "~/.local", "Library"],

    // Writes: denyWrite takes precedence over allowWrite and is never prompted.
    // allowWrite also grants read access to the same paths.
    "allowWrite": [".", "/tmp"],
    "denyWrite": [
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
      "~/.config/opencode/opencode.jsonc"
    ]
  }
}
```
