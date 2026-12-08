---
name: opencode-security-suite-ui
description: >-
  Canonical settings UI design system and cross-plugin parity checklist for the
  OpenCode Security Suite (opencode-sandbox, opencode-mcp-sandbox, and
  opencode-leak-guard). Use when designing, editing, or auditing src/gui.tsx in
  any of the three companion plugins so all three stay coherent and easy for
  non-technical users.
---

# OpenCode Security Suite — Settings UI Design System

The three companion plugins are separate repositories that form one unified security suite:
- `opencode-sandbox` (built-in file, terminal, and network protection)
- `opencode-mcp-sandbox` (local & remote MCP server isolation and blocking)
- `opencode-leak-guard` (websearch, webfetch, remote links, secret scanning, and `opencode.json` hardening)

All three `SettingsPage` implementations (`src/gui.tsx`) MUST share the exact same visual language, page structure, terminology tone, and component patterns.

---

## 1. Core UX Principles

1. **Design for non-technical users first.** Assume the user does not know what `srt`, `PTY`, `Unix sockets`, `SSRF`, `JSONC`, or `CWD dotfiles` mean.
2. **Plain English everywhere.** Every card and setting row MUST have a clear plain-English title and a concise 1-sentence description explaining what it actually does for the user.
3. **Progressive disclosure.** Keep everyday controls immediately visible; tuck technical/rarely-changed options into a collapsed `Advanced ...` drawer toggled by `<ctx.ui.Button variant="ghost" size="small" icon={open() ? "chevron-down" : "chevron-right"}>`.
4. **Restrained, helpful tooltips (`InfoTip`).** Add an `<InfoTip>` (`ctx.ui.Icon name="info"` wrapped in `<ctx.ui.Tooltip>`) only where extra context or an example genuinely helps (typically 3–8 per page). Never put tooltips on self-explanatory switches like "Show prompt bubble".
5. **Contextual actions.** Bulk buttons MUST live inside the header of the exact card they affect (never scattered in an unrelated overview card).
6. **Never remove existing functionality.** Every existing RPC, setting, command, composer pill, titlebar item, and `SettingsPage.entries` anchor must keep working.

---

## 2. Canonical Page Skeleton (Top to Bottom)

Every plugin's `SettingsPage` container uses:
```tsx
<div style={{ display: "flex", "flex-direction": "column", gap: "14px", padding: "12px 0" }}>
```

Sections appear in this exact order:

Plugins with per-project settings render a **scope tab bar** above the sections: one scrollable `role="tablist"` line (a **Global** tab plus one tab per known project) with `ctx.ui.IconButton` prev/next arrows. Per-tab rules:

- Project tabs open with a **project-overrides summary card** (override count, project config path, per-setting reset, `Reset all overrides`) — a status summary, not a technical control, so it does not belong in an Advanced drawer.
- The hero (including `View rules` and the 3-pill strip with the session-scoped `Temporary approvals`) renders on every tab; global-only runtime controls (enable/emergency row), the Activity Log card, and the Security Suite card render on the Global tab only.
- **Display & Controls** renders on every tab; on project tabs hide advanced items whose edits would silently write the global file (e.g. `Ignored violations`) and keep global-only rows visible but disabled with a `Global only` badge.

1. **Status Hero Card (`SettingsCard`)**
   - `CardHeader` with plugin icon (`lock` / `mcp` / `shield`), title, live `StatusBadge` (`dot: true`), plain-English subtitle, and `Refresh` button (wrapped in `Tooltip`).
   - Error/warning `CalloutBanner`s when `configError`, warnings, or missing runtime occur.
   - 3-pill horizontal summary bar (`StatPill`s with `flex: "1 1 130px"`).
   - Primary enable/emergency control row (divided) and, where applicable, clickable preset cards (`flex: "1 1 180px"`, title + `Active` badge + 1-line plain summary).
2. **Core Protection Card(s) (`SettingsCard`)**
   - `CardHeader` with icon, title, live status badge (when meaningful), description, and contextual bulk buttons.
   - Divided `SettingRow`s (`divided` prop adds `padding-top: 10px; border-top: 1px solid var(--border-weak-base)`).
   - Mutually exclusive choices use `SegmentedControl` with semantic tones (`safe` / `caution` / `open` / `neutral`).
   - Lists of domains, paths, ports, or URLs ALWAYS use `RuleListEditor` / `PolicyListEditorView` (scrollable item list with `×` remove buttons + `TextInput` + `Add` button supporting Enter and comma/newline paste).
   - Technical/rare controls go inside a collapsible `Advanced ...` drawer at the bottom of the card.
3. **Activity Log Card (`SettingsCard`, collapsible)**
   - Collapsed by default: chevron + `console` icon + `Activity Log` + count `StatusBadge` (`N events`) + `View log` / `Hide log` button.
   - Expanded: semantic `SegmentedControl` filter, keyword search (`ctx.ui.TextInput`), `Refresh`, `Clear log`, and color-coded left-accented log entries (`height` or `max-height` `220px`, monospace `11px`).
4. **Display & Controls Card (`SettingsCard`)**
   - `CardHeader` with `appearance` icon, title `Display & Controls`.
   - `Show prompt bubble` switch (`id="show-bubble"`).
   - `Show header status icon` switch (`id="show-header-button"`).
   - `Configuration file` row with path description and `Open <filename>.json` button (`icon="open-file"`).
5. **OpenCode Security Suite Card (`SettingsCard`)**
   - Shown when `companions().length > 0`.
   - Caution border/tint when any companion is missing.
   - `CardHeader` with `shield` icon, title `OpenCode Security Suite`, badge (`Complete (3/3)` or `X/3 installed`), and `Check Updates` / `Update <Self>` / `Update All` / `Install Both` actions.
   - Uniform companion rows (`ITEM_CARD_STYLE`): title + status `StatusBadge` (`dot: true`) + version (`vX.Y.Z`) + summary/recommendation + `Update` / `GitHub` / `npm` / `Install` buttons.
6. **Links (`ctx.ui.SettingsSection title="Links"`)**
   - Standard 3 rows: `GitHub repository` (`Open GitHub`), `Issue tracker` (`Open Issues`), `npm package` (`Open npm`).

---

## 3. Shared Visual Tokens

Keep these exact values identical across all three `src/gui.tsx` files:

```ts
const PALETTE = {
  safe:    { color: "#3f8f5b", rgb: "63, 143, 91" },
  caution: { color: "#c28a2b", rgb: "194, 138, 43" },
  danger:  { color: "#d0605e", rgb: "185, 74, 72" },
  info:    { color: "#8a99ad", rgb: "130, 145, 165" },
} as const;
```

- **Outer card (`SettingsCard`)**: `border: 1px solid var(--border-weak-base)`, `border-radius: 10px`, `padding: 16px`, `gap: 12px`.
- **Nested item card (`ITEM_CARD_STYLE`)**: `padding: 12px`, `border-radius: 8px`, `border: 1px solid var(--border-weak-base)`, `background: var(--surface-base)`.
- **Typography**:
  - Card title: `14px`, `font-weight: 600`
  - Row title: `13px`, `font-weight: 500`
  - Description / subtitle: `12px`, `opacity: 0.72`, `line-height: 1.4`–`1.45`
  - Badges / metadata / logs: `11px`
  - Monospace paths/domains/logs: `ctx.appearance?.font("mono") ?? "monospace"`
- **Semantic mapping**:
  - Green (`safe`): Protected, Sandboxed, Block (when blocking a leak vector), Installed, All checks passed
  - Amber (`caution`): Partially protected, No sandbox, Allowed (unisolated remote), Redact / Ask first / Allowlist, Unsaved changes, Restart OpenCode
  - Red (`danger` / `open`): Blocked (on a server row), Disabled / Paused, Unrestricted / Off, High-severity finding, Config error

---

## 4. Cross-Plugin Parity Checklist

Before finishing any GUI change in any of the three plugins, verify:
- [ ] Card spacing, padding, border radii, and `PALETTE` colors match the tokens above.
- [ ] Every visible setting row has a plain-English title + 1-sentence description.
- [ ] No raw `<input>` is used where `ctx.ui.TextInput` or `RuleListEditor` belongs.
- [ ] `InfoTip` tooltips are used selectively (helpful context only, not clutter).
- [ ] Technical/rare options live inside a collapsible `Advanced ...` drawer.
- [ ] Plugins with per-project settings: scope tab bar present, hero rendered on every tab, global-only controls Global-tab-only, `Display & Controls` rendered on every tab.
- [ ] `Display & Controls`, `OpenCode Security Suite`, and `Links` match the sibling plugins.
- [ ] Every `SettingsPage.entries` `id` matches an actual `id="..."` in the rendered DOM.
- [ ] `npm run all` (`tsc --noEmit`, `build`, and tests) passes cleanly.
