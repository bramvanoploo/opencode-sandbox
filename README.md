# opencode-sandbox

OS-level sandboxing plugin for [OpenCode](https://opencode.ai/) (v2 plugin API).

`opencode-sandbox` is based on the [`pi-sandbox`](https://github.com/carderne/pi-sandbox) plugin for Pi ([Pi package page](https://pi.dev/packages/pi-sandbox) · [GitHub](https://github.com/carderne/pi-sandbox)), created by **Chris Arderne** (`@carderne`). `pi-sandbox` itself builds on [`pi-mono`](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/sandbox/index.ts) by **Mario Zechner** and [`@carderne/sandbox-runtime`](https://www.npmjs.com/package/@carderne/sandbox-runtime) (forked from Anthropic's [`sandbox-runtime`](https://github.com/anthropic-experimental/sandbox-runtime)).

Sandboxes OpenCode like this:
- **File tools (`read`, `write`, `edit`, `patch`, `glob`, `grep`, `list`, `cd`)**: direct control using allow/deny lists with native OpenCode permission prompts (`once` / `always` / `reject`).
- **Shell (`shell` / `bash` and user shell)**: uses [`@bramvanoploo/sandbox-runtime`](https://www.npmjs.com/package/@bramvanoploo/sandbox-runtime) (`bubblewrap` on Linux, `sandbox-exec` on macOS) to restrict network domains/ports and filesystem access at the OS level.
- **Activity Log**: records allowed, blocked, and OS-sandboxed actions with secret redaction to a bounded, rotating JSONL log (`~/.config/opencode/sandbox-audit.jsonl`), viewable in OpenCode Desktop (**Settings → Sandbox** / **Activity Log** dialog) and via `/sandbox-log`.

## Companion Plugins

`@bramvanoploo/opencode-sandbox` is designed to work alongside two strongly recommended **companion plugins** (which can be installed and updated—along with `opencode-sandbox` itself—directly from **Settings → Sandbox** in OpenCode Desktop or via `sandbox.install-companions` / `sandbox.update-plugins` in the TUI):

- **`@bramvanoploo/opencode-sandbox`** (this plugin) sandboxes OpenCode's built-in file tools (`read`, `write`, `edit`, `patch`, `glob`, `grep`, `list`, `cd`), `webfetch`, and `shell`/`bash` commands.
- **[`@bramvanoploo/opencode-mcp-sandbox`](https://github.com/bramvanoploo/opencode-mcp-sandbox)** ([npm](https://www.npmjs.com/package/@bramvanoploo/opencode-mcp-sandbox)) sandboxes **local and remote MCP servers** — closing the gap that `opencode-sandbox` cannot intercept.
- **[`@bramvanoploo/opencode-leak-guard`](https://github.com/bramvanoploo/opencode-leak-guard)** ([npm](https://www.npmjs.com/package/@bramvanoploo/opencode-leak-guard)) closes **websearch, webfetch redirect, remote Git reference, push, and outbound LLM secret leaks**.

## Prerequisites

`@bramvanoploo/sandbox-runtime` requires [`ripgrep`](https://github.com/BurntSushi/ripgrep) (`rg`) on your `PATH` (and `bubblewrap` / `bwrap` + `socat` on Linux).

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

## Documentation

- [Configuration](./documentation/configuration.md) — global/project `sandbox.json`, JSONC support, and default allow/deny rules. A project-level config (for example from a cloned repository) can widen allowances but can never weaken containment — containment keys set in a project config are ignored with a startup warning.
- [Native Permission Prompts & Audit Log](./documentation/permissions.md) — `once` / `always` / `reject` prompts, rule persistence, and recent access log
- [Commands, Shortcuts, Desktop UI & Tools](./documentation/commands-and-ui.md) — slash commands, `Alt+S`, OpenCode Desktop pill/dialog/settings, and agent tools
- [Differences from `pi-sandbox`](./documentation/pi-sandbox-differences.md) — OpenCode-specific adaptations

## Credits & Acknowledgements

- **Original plugin:** [`pi-sandbox`](https://github.com/carderne/pi-sandbox) ([Pi package page](https://pi.dev/packages/pi-sandbox)) by **Chris Arderne** (`@carderne`), MIT License.
- **OS sandbox runtime:** [`@bramvanoploo/sandbox-runtime`](https://www.npmjs.com/package/@bramvanoploo/sandbox-runtime), forked from [`@carderne/sandbox-runtime`](https://www.npmjs.com/package/@carderne/sandbox-runtime) by **Chris Arderne** and [`anthropic-experimental/sandbox-runtime`](https://github.com/anthropic-experimental/sandbox-runtime).
- **Original Pi sandbox foundation:** [`badlogic/pi-mono`](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/examples/extensions/sandbox/index.ts) by **Mario Zechner**, MIT License.

## License

[MIT](./LICENSE)
