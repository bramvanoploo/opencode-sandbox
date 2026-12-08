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
- **Titlebar Button**: display-only lock pill showing active/busy state and the active scope (can be hidden via `showHeaderButton: false`).
- **Status & Activity Log Dialog**: shows active rules and a filterable **Activity Log** tab (`All`, `Allowed`, `Blocked`, `Shell`, keyword search, **Open log file**, **Clear log**) backed by the bounded log file, with **Refresh**, **Read-only**, **Clear grants**, **Enable/Disable**, and **Close** actions.
- **Settings Page (`Settings → Sandbox`)**: a scope tab bar (**Global** + one tab per known project, with prev/next arrows) above a beginner-friendly layout organized into **Sandbox** status hero (with `View rules`, `Refresh`, protection mode/internet/temporary-approvals pills, `Enable sandbox`, `Read-only mode (this session)`, `Also protect your terminal commands`, and `Remember "Allow always" choices`), **Internet Access** (`Enable network sandbox`, `Allowed websites`, `Blocked websites`, and collapsible `Advanced network options (ports, local servers & SSH)`), **File Access** (`Enable filesystem sandbox`, `Folders allowed to read`, `Protected folders (never read)`, `Folders allowed to edit`, `Protected files (never edit)`, and `Protect project config & dotfiles`), collapsible **Activity Log** (filter, search, refresh, clear, open log file), **Display & Controls** (`Show prompt bubble`, `Show header status icon`, `Open sandbox.json`, and collapsible `Advanced configuration options` for `Load per-project sandbox.json`, `Let AI request access via tool`, and `Ignored violations`), **OpenCode Security Suite** (companion status, `Check Updates`, `Update All`, `Install Both`, and per-plugin `Update` buttons), and **Links**. Domain/port lists support comma- or newline-separated paste; path, socket, and ignored-violation lists support newline-separated paste. Project tabs add a project-overrides summary card (override count, project config path, per-setting **Project override** badges with Reset buttons, **Reset all overrides**) and hide global-only controls (enablement, containment toggles, `ignoreViolations`, Activity Log, Security Suite); the hero and Display & Controls render on every tab.
- **Command Palette & Shortcut**: `Alt+S` toggles the sandbox; commands are registered for toggle, read-only mode, clear session grants, status & audit log, activity log, and settings.

## Startup & Optional Agent Tools

- **Disable at startup**: set `OPENCODE_NO_SANDBOX=1` in the environment.
- **Optional agent tools** (when `enableAccessRequestTool: true`):
  - `sandbox_status` — inspect current enabled state and effective rules
  - `sandbox_request_access` — explicitly request read, write, or domain approval ahead of time
