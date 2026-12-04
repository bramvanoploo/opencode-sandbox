# Commands, Shortcuts, Desktop UI & Tools

## Slash Commands

- `/sandbox` — show current sandbox configuration, session grants, and recent access log
- `/sandbox-enable` — enable the sandbox for this session
- `/sandbox-disable` — disable the sandbox for this session
- `/sandbox-readonly` — toggle temporary read-only mode (blocks all file and OS shell writes for this session without editing `sandbox.json`)
- `/sandbox-reset` — clear all temporary session-only sandbox allowances
- `/sandbox-allow <domain|read|write> <target> [session|project|global]` — add an allow rule

## TUI Integration

- **`Alt+S`**: toggles the sandbox on/off.
- **Command palette**: `sandbox.toggle` and `sandbox.status`.
- **Toast notifications**: surfaces enable/disable changes, configuration warnings, and errors.

## OpenCode Desktop Integration

- **Composer Pill**: displays `Sandbox`, `Read-only`, or `Sandbox off` (plus `· N temp` when session grants are active) with quick actions to toggle sandboxing, toggle read-only mode, clear session grants, view rules & audit log, open Settings, or open project/global `sandbox.json`.
- **Titlebar Button**: lock pill showing active/busy state that toggles the sandbox on click.
- **Status & Audit Log Dialog**: shows active rules and the recent access log, with **Refresh**, **Read-only**, **Clear grants**, **Enable/Disable**, and **Close** actions.
- **Settings Page (`Settings → Sandbox`)**: choose whether edits target Global or Project `sandbox.json` (default: Global), toggle runtime options (`Enable sandbox`, `Enable network sandbox`, `Enable filesystem sandbox`, `Sandbox user shell`, `Persist approvals to` defaulting to Session Only), manage `Allowed domains`, `Denied domains`, `Allowed ports`, Unix sockets, read/write rules, and `Ignore violations`, and open config files.
- **Command Palette & Shortcut**: `Alt+S` toggles the sandbox; commands are registered for toggle, read-only mode, clear session grants, status & audit log, and settings.

## Startup & Optional Agent Tools

- **Disable at startup**: set `OPENCODE_NO_SANDBOX=1` in the environment.
- **Optional agent tools** (when `enableAccessRequestTool: true`):
  - `sandbox_status` — inspect current enabled state and effective rules
  - `sandbox_request_access` — explicitly request read, write, or domain approval ahead of time
