# Native Permission Prompts & Audit Log

## How Accesses Are Evaluated

The same checks apply to calls nested inside the `batch` tool: batched policy tools (read, write, edit, shell, webfetch, ...) are checked exactly like direct calls, and a nested tool the sandbox cannot verify is blocked with a note to call it directly.

When a tool attempts a read, write, or network domain access:
- **Explicit denies** (`denyRead` more specific than `allowRead`, `denyWrite`, `deniedDomains`, or active **read-only mode**) are blocked immediately without prompting.
- **Allow-listed targets** (`allowRead`, `allowWrite`, `allowedDomains`) proceed without prompting.
- **Unlisted targets** trigger OpenCode's native permission prompt (`sandbox_read`, `sandbox_write`, `sandbox_domain`):
  - **Allow once**: permits the current operation (for shell domains, temporarily permits the domain for that command).
  - **Allow always**: approves and persists the rule both in OpenCode's permission store and in `sandbox.json` when `persistAlwaysTo` is `"global"` or `"project"` (default `"session"` keeps approvals in memory for the current session only).
  - **Reject**: blocks the tool call.

## Audit Log

The plugin keeps an in-memory ring buffer of the last **25** blocked or prompted accesses (`denied`, `once`, `always`, `rejected`) for the current session:
- View the log via `/sandbox` in chat.
- View the **Recent Access Log** in OpenCode Desktop by clicking the Sandbox pill → **View rules & audit log** (or running **Sandbox status & audit log** from the command palette).
