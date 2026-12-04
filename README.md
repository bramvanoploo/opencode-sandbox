# opencode-sandbox

OS-level sandboxing plugin for [OpenCode](https://opencode.ai/) (v2 plugin API).

`opencode-sandbox` is based on the [`pi-sandbox`](https://github.com/carderne/pi-sandbox) plugin for Pi ([Pi package page](https://pi.dev/packages/pi-sandbox) · [GitHub](https://github.com/carderne/pi-sandbox)), created by **Chris Arderne** (`@carderne`). `pi-sandbox` itself builds on [`pi-mono`](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/sandbox/index.ts) by **Mario Zechner** and [`@carderne/sandbox-runtime`](https://www.npmjs.com/package/@carderne/sandbox-runtime) (forked from Anthropic's [`sandbox-runtime`](https://github.com/anthropic-experimental/sandbox-runtime)).

Sandboxes OpenCode like this:
- **File tools (`read`, `write`, `edit`, `patch`, `glob`, `grep`, `list`, `cd`)**: direct control using allow/deny lists with native OpenCode permission prompts (`once` / `always` / `reject`).
- **Shell (`shell` / `bash` and user shell)**: uses [`@carderne/sandbox-runtime`](https://www.npmjs.com/package/@carderne/sandbox-runtime) (`bubblewrap` on Linux, `sandbox-exec` on macOS) to restrict network and filesystem access at the OS level.

## Prerequisites

`@carderne/sandbox-runtime` requires [`ripgrep`](https://github.com/BurntSushi/ripgrep) (`rg`) on your `PATH` (and `bubblewrap` / `bwrap` + `socat` on Linux).

## Installation

### Via npm (recommended)

```bash
opencode plugin add @bramvanoploo/opencode-sandbox
```

Or add `"@bramvanoploo/opencode-sandbox"` to `"plugins"` in your global `~/.config/opencode/opencode.json` (or a project-level `opencode.json`):

```jsonc
{
  "plugins": [
    "@bramvanoploo/opencode-sandbox"
  ]
}
```

Or pass inline plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@bramvanoploo/opencode-sandbox",
      "options": {
        "enableAccessRequestTool": true
      }
    }
  ]
}
```

### From a local checkout

Clone and build the plugin:

```bash
git clone https://github.com/bramvanoploo/opencode-sandbox.git
cd opencode-sandbox
npm install
npm run build
```

Then add `/path/to/opencode-sandbox` to `"plugins"` in your `opencode.json`.

## Uninstallation

1. **Remove the plugin entry:**
   - If installed via `opencode plugin add`, run:
     ```bash
     opencode plugin remove @bramvanoploo/opencode-sandbox
     ```
   - Otherwise, remove the `"@bramvanoploo/opencode-sandbox"` (or local path) entry from `"plugins"` in `~/.config/opencode/opencode.json` (and any project `opencode.json`).
2. **Optional — remove sandbox config files:**
   ```bash
   rm -f ~/.config/opencode/sandbox.json .opencode/sandbox.json
   ```
3. Restart OpenCode (or reload configuration) so the background server unloads the plugin.

## Configuration

Configuration is loaded from:
- Global: `~/.config/opencode/sandbox.json` (respects `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME`)
- Project: `.opencode/sandbox.json` (can be disabled globally by setting `"loadProjectConfig": false` in global config)

JSONC comments (`//` and `/* ... */`) are supported. Scalar settings in the project config override global settings (except `allowProcessSignals` and `loadProjectConfig`, which are global-only). Path and domain arrays from global and project configs are combined and deduplicated.

See [`sandbox.json`](./sandbox.json) for an example configuration.

```jsonc
{
  "enabled": true,
  "sandboxUserShell": true,          // Set false to only sandbox agent `shell` tool calls
  "enableAccessRequestTool": false,  // Enable sandbox_status and sandbox_request_access tools
  "loadProjectConfig": true,         // Global-only: set false to ignore .opencode/sandbox.json
  "persistAlwaysTo": "project",      // Where "Allow always" syncs rules: "project" | "global" | "session"
  "network": {
    "disabled": false,               // Set true to disable network proxy/--unshare-net while keeping fs sandbox
    "allowLocalBinding": true,
    "allowAllUnixSockets": true,
    "allowUnauthenticatedSocksProxy": true,
    "sshProxy": true,
    "allowSSHAgentSocket": false,
    "allowedDomains": ["github.com", "*.github.com"],
    "deniedDomains": []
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

## Native Permission Prompts

When a tool attempts an unlisted read, write, or network domain access:
- Explicit denies (`denyRead` more specific than `allowRead`, `denyWrite`, `deniedDomains`) are blocked immediately without prompting.
- Unlisted accesses trigger OpenCode's native permission prompt (`sandbox_read`, `sandbox_write`, `sandbox_domain`):
  - **Allow once**: permits the current operation (for shell domains, temporarily permits the domain for that command).
  - **Allow always**: approves and persists the rule both in OpenCode's permission store and in `sandbox.json` (controlled by `persistAlwaysTo`, default `"project"`) so OS-level shell sandboxing stays in sync.
  - **Reject**: blocks the tool call.

## Commands, Shortcuts & Tools

- **Slash commands**:
  - `/sandbox` — show current sandbox configuration and session grants
  - `/sandbox-enable` — enable the sandbox for this session
  - `/sandbox-disable` — disable the sandbox for this session
  - `/sandbox-allow <domain|read|write> <target> [session|project|global]` — add an allow rule
- **TUI shortcut**: `Alt+S` toggles the sandbox on/off (and `sandbox.status` / `sandbox.toggle` are available in the command palette).
- **Disable at startup**: set `OPENCODE_NO_SANDBOX=1` in the environment.
- **Optional agent tools** (when `enableAccessRequestTool: true`):
  - `sandbox_status` — inspect current enabled state and effective rules
  - `sandbox_request_access` — explicitly request read, write, or domain approval ahead of time

## Differences from `pi-sandbox`

- **Native permissions (Option A):** Uses OpenCode's built-in `permission.assert` (`once` / `always` / `reject`) instead of a custom rule-editing modal with timeout.
- **Additional OpenCode tools covered:** Also checks `glob`, `grep`, `list`, `patch`/`apply_patch`, `cd`, and non-root `shell` `cwd`.
- **Commands & TUI:** `/sandbox-allow` applies grants immediately with an optional scope argument; TUI adds `Alt+S` toggle, `sandbox.status` palette alert, and toast notifications (no JSX footer widget).
- **User `!` shell commands:** Explicitly denied `deniedDomains` are blocked before spawning, while unlisted domains on user `!` shell commands are enforced by the OS sandbox proxy rather than pre-prompted (because OpenCode's `shell.hook("create.before")` does not carry a `sessionID`).
- **Startup disable:** Use `OPENCODE_NO_SANDBOX=1` (OpenCode plugins cannot register custom CLI flags like `--no-sandbox`).

## Credits & Acknowledgements

- **Original plugin:** [`pi-sandbox`](https://github.com/carderne/pi-sandbox) ([Pi package page](https://pi.dev/packages/pi-sandbox)) by **Chris Arderne** (`@carderne`), MIT License.
- **OS sandbox runtime:** [`@carderne/sandbox-runtime`](https://www.npmjs.com/package/@carderne/sandbox-runtime) by **Chris Arderne**, forked from [`anthropic-experimental/sandbox-runtime`](https://github.com/anthropic-experimental/sandbox-runtime).
- **Original Pi sandbox foundation:** [`badlogic/pi-mono`](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/sandbox/index.ts) by **Mario Zechner**, MIT License.
