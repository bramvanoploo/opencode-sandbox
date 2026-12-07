# Agent Guidelines — `opencode-sandbox`

This repository is part of the **OpenCode Security Suite**, alongside two companion plugins:
- `opencode-sandbox` (this repo — built-in file, terminal, and network sandbox)
- `opencode-mcp-sandbox` (local & remote MCP server isolation and blocking)
- `opencode-leak-guard` (egress, redirect, secret-scanning, and `opencode.json` hardening)

All three plugins MUST maintain the same visual language, page structure, and beginner-friendly UX in `src/gui.tsx`.

---

## Settings UI Rules (`src/gui.tsx`)

### 1. Audience & Copy
- **Write for non-technical users.** Avoid raw jargon in titles; explain every option in one clear plain-English sentence.
- Use `<InfoTip>` (`ctx.ui.Icon name="info"` + `ctx.ui.Tooltip`) **sparingly** — only where extra context or an example genuinely helps. Never add tooltips to obvious toggles like "Show prompt bubble".
- Keep technical options (ports, local binding, Unix sockets, SSH proxy/agent, per-project overrides, access-request tool, ignored violations) inside collapsible `Advanced ...` drawers toggled with `<ctx.ui.Button variant="ghost" size="small">`.

### 2. Mandatory Page Section Order
Keep `SettingsPage` in this exact top-to-bottom order (gap `14px`, padding `12px 0`):
1. **Status Hero (`SettingsCard`)**: `lock` icon, title `Sandbox`, live `StatusBadge` (`dot: true`), plain subtitle, `View rules` and `Refresh` buttons, 3-pill `StatPill` strip (`Protection mode`, `Internet sandbox`, `Temporary approvals` with inline `Clear` button when > 0), and divided runtime controls (`Enable sandbox`, `Read-only mode (this session)`, `Also protect your terminal commands`, `Remember "Allow always" choices`).
2. **Internet Access (`SettingsCard`, `id="network-policies"`, shown when enabled)**: `globe` icon, live status badge, `Enable network sandbox`, `Allowed websites`, `Blocked websites`, and collapsible `Advanced network options (ports, local servers & SSH)`.
3. **File Access (`SettingsCard`, `id="filesystem-policies"`, shown when enabled)**: `folder` icon, live status badge, `Enable filesystem sandbox`, `Folders allowed to read`, `Protected folders (never read)`, `Folders allowed to edit`, `Protected files (never edit)`, and `Protect project config & dotfiles`.
4. **Activity Log (`SettingsCard`, collapsible)**: Chevron + `console` icon + `Activity Log` + event count `StatusBadge` + `View log` / `Hide log` button; expands to `ActivityLogViewer` (filter `SegmentedControl`, search `TextInput`, `Refresh`, `Clear log`, `Open log file`).
5. **Display & Controls (`SettingsCard`)**: `Show prompt bubble` (`id="show-bubble"`), `Show header toggle button` (`id="show-header-button"`), `Open sandbox.json`, and collapsible `Advanced configuration options` (`Load per-project sandbox.json`, and when enabled: `Let AI request access via tool`, `Ignored violations`).
6. **OpenCode Security Suite (`SettingsCard`)**: Companion status cards, `Check Updates`, `Update All`, `Install Both` — must match `opencode-mcp-sandbox` and `opencode-leak-guard`.
7. **Links (`ctx.ui.SettingsSection title="Links"`)**: GitHub, Issues, npm.

### 3. Shared Design Tokens & Components (Do Not Drift)
- Colors (`PALETTE`):
  - `safe`: `#3f8f5b` (`63, 143, 91`)
  - `caution`: `#c28a2b` (`194, 138, 43`)
  - `danger`: `#d0605e` (`185, 74, 72`)
  - `info`: `#8a99ad` (`130, 145, 165`)
- Outer cards: `border: 1px solid var(--border-weak-base)`, `border-radius: 10px`, `padding: 16px`, `gap: 12px`.
- Nested item cards: `padding: 12px`, `border-radius: 8px`, `border: 1px solid var(--border-weak-base)`, `background: var(--surface-base)`.
- Lists of domains, ports, sockets, paths, or ignored violations MUST use `PolicyListEditorView` (supporting Enter and comma/newline paste, never raw `<input>`).
- Use `ctx.ui.Button` for collapsible drawer toggles so they match OpenCode's native focus/hover styles and stay testable in `test/gui.test.ts`.

### 4. Repo-Specific Invariants
- Never remove existing RPC methods, `SettingsPage.entries` IDs, `ComposerPill`, `TitlebarItem`, Status Dialog, or `Command` registrations.
- When `activeSettings().enabled` is `false`, hide inactive policy controls (network, filesystem, read-only, user-shell, persist, access-request tool, ignored violations) while keeping `Enable sandbox`, display toggles, `Open sandbox.json`, and `Load project sandbox.json` accessible.
- `parseStatusResponse` in `src/gui.tsx` MUST preserve `companions` and `selfUpdate` from the RPC payload.
- Keep `src/gui.tsx` compatible with `test/gui.test.ts`'s SolidJS mock (uses `createSignal`, `createEffect`, `For`, ternary conditionals).
- For deeper cross-plugin UI reference and the parity checklist, read `.agents/skills/opencode-security-suite-ui/SKILL.md`.

## Verification
Before finishing any change, always run:
```bash
npm run all
```
All type checks (`tsc --noEmit`), builds (`dist/gui-experimental.cjs`), and tests MUST pass.
