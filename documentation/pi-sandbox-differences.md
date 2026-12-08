# Differences from `pi-sandbox`

- **Native permissions (Option A):** Uses OpenCode's built-in `permission.assert` (`once` / `always` / `reject`) instead of a custom rule-editing modal with timeout.
- **Additional OpenCode tools covered:** Also checks `glob`, `grep`, `list`, `patch`/`apply_patch`, `cd`, and non-root `shell` `cwd`.
- **Commands, TUI & Desktop GUI:** `/sandbox-allow` applies grants immediately with an optional scope argument; `/sandbox-readonly` and `/sandbox-reset` add session read-only mode and grant clearing; TUI adds `Alt+S` toggle, `sandbox.status` palette alert, and toast notifications; OpenCode Desktop adds a Composer Pill, a display-only Titlebar lock pill, a Status & Audit Log dialog, and a `Settings → Sandbox` page.
- **User `!` shell commands:** Explicitly denied `deniedDomains` are blocked before spawning, while unlisted domains on user `!` shell commands are enforced by the OS sandbox proxy rather than pre-prompted (because OpenCode's `shell.hook("create.before")` does not carry a `sessionID`).
- **Startup disable:** Use `OPENCODE_NO_SANDBOX=1` (OpenCode plugins cannot register custom CLI flags like `--no-sandbox`).
