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

The plugin records both **allowed** actions (`allowed`, `once`, `always`, and OS-sandboxed `shell` commands) and **blocked** actions (`denied`, `rejected`) in a bounded in-memory ring buffer (200 entries) and flushes asynchronously to `~/.config/opencode/sandbox-audit.jsonl` (rotated at 256 KB with at most 1 backup file so disk usage stays bounded without slowing down tool calls):
- View recent activity via `/sandbox` or filter history via `/sandbox-log [allowed|blocked|shell|clear]` in chat.
- View the **Activity Log** in OpenCode Desktop via the Sandbox pill → **View activity log** (or **Sandbox activity log** in the command palette).
