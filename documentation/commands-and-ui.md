# Commands, Shortcuts, Desktop UI & Tools

## Slash Commands

- `/sandbox` — show current sandbox configuration, session grants, and recent activity
- `/sandbox-log [allowed|blocked|shell|clear]` — inspect or clear the persistent sandbox activity log (`~/.config/opencode/sandbox-audit.jsonl`)
- `/sandbox-enable` — enable the sandbox for this session
- `/sandbox-disable` — disable the sandbox for this session
- `/sandbox-readonly` — toggle temporary read-only mode (blocks all file and OS shell writes for this session without editing `sandbox.json`)
- `/sandbox-reset` — clear all temporary session-only sandbox allowances
- `/sandbox-allow <domain|read|write> <target> [session|project|global]` — add an allow rule

## TUI Integration

- **`Alt+S`**: toggles the sandbox on/off.
- **Command palette**: `sandbox.toggle`, `sandbox.status` (includes companion plugin status), `sandbox.install-companions` (install missing companion plugins), and `sandbox.update-plugins` (check npm for updates and update `opencode-sandbox` or companion plugins).
- **Toast notifications**: surfaces enable/disable changes, companion install results, configuration warnings, and errors.

## OpenCode Desktop Integration

- **Composer Pill**: displays `Sandbox`, `Read-only`, or `Sandbox off` (plus `· N temp` when session grants are active) with quick actions to install missing companion plugins (opens Settings), toggle sandboxing, toggle read-only mode, clear session grants, view rules & status, open the activity log, or open Settings (can be hidden via `showBubble: false`).
- **Titlebar Button**: lock pill showing active/busy state that toggles the sandbox on click (can be hidden via `showHeaderButton: false`).
- **Status & Activity Log Dialog**: shows active rules and a filterable **Activity Log** tab (`All`, `Allowed`, `Blocked`, `Shell`, keyword search, **Open log file**, **Clear log**) backed by the bounded log file, with **Refresh**, **Read-only**, **Clear grants**, **Enable/Disable**, and **Close** actions.
- **Settings Page (`Settings → Sandbox`)**: configure global `sandbox.json` runtime options (`Enable sandbox`, `Enable network sandbox`, `Enable filesystem sandbox`, `Sandbox user shell`, `Persist Allow always to` with `Session only` default or `Global`, `Show prompt bubble`, `Show header toggle button`, `Load project sandbox.json`), view, one-click install, and check/update **Companion Sandbox Plugins** (`opencode-mcp-sandbox` and `opencode-leak-guard`) as well as `opencode-sandbox` itself (`Check Updates`, `Update Sandbox`, `Update All`, and per-plugin `Update` buttons), manage `Allowed domains`, `Denied domains`, `Allowed ports`, Unix sockets, read/write rules, and `Ignored violations`, inspect/filter the **Activity Log** (shown once a log file exists) by category or keyword, open global config/log files, and access repository/npm **Links**.
- **Command Palette & Shortcut**: `Alt+S` toggles the sandbox; commands are registered for toggle, read-only mode, clear session grants, status & audit log, activity log, and settings.

## Startup & Optional Agent Tools

- **Disable at startup**: set `OPENCODE_NO_SANDBOX=1` in the environment.
- **Optional agent tools** (when `enableAccessRequestTool: true`):
  - `sandbox_status` — inspect current enabled state and effective rules
  - `sandbox_request_access` — explicitly request read, write, or domain approval ahead of time
