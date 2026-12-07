import {
  Command,
  ComposerPill,
  Plugin,
  SettingsPage,
  Style,
  TitlebarItem,
  type Context as GuiPluginContext,
  type IconName,
} from "@opencode/plugin/gui";
import { createEffect, createSignal, For, type JSX } from "solid-js";
import type { CompanionPluginId, CompanionPluginStatus, PluginUpdateInfo, TriadPluginId } from "./companions.js";
import {
  DEFAULT_SETTINGS_SNAPSHOT,
  extractNotifyPayload,
  formatRpcError,
  getOutdatedPlugins,
  isRecord,
  parseAllowedPorts,
  SandboxRpc,
  type AuditEntry,
  type PersistScope,
  type SandboxStatusPayload,
} from "./rpc.js";

const SANDBOX_LINKS: ReadonlyArray<{
  title: string;
  description: string;
  icon: IconName;
  label: string;
  url: string;
}> = [
  {
    title: "GitHub repository",
    description: "Source code, releases, and documentation.",
    icon: "github",
    label: "Open GitHub",
    url: "https://github.com/bramvanoploo/opencode-sandbox",
  },
  {
    title: "Issue tracker",
    description: "Report bugs or request new features.",
    icon: "circle-exclamation",
    label: "Open Issues",
    url: "https://github.com/bramvanoploo/opencode-sandbox/issues",
  },
  {
    title: "npm package",
    description: "Published @bramvanoploo/opencode-sandbox package on npmjs.",
    icon: "cube",
    label: "Open npm",
    url: "https://www.npmjs.com/package/@bramvanoploo/opencode-sandbox",
  },
];

async function openGlobalConfigPath(
  path: string,
  deps: {
    desktop?: { launch: (target: string) => Promise<unknown> };
    system: { copy: (text: string) => Promise<void> };
    toast: { show: (opts: { title: string; description: string; variant?: "error"; icon?: IconName }) => void };
  },
): Promise<void> {
  if (!path) return;
  try {
    if (deps.desktop) {
      await deps.desktop.launch(path);
      return;
    }
    await deps.system.copy(path);
    deps.toast.show({
      title: "Sandbox",
      description: `Copied config path: ${path}`,
    });
  } catch (error) {
    deps.toast.show({
      title: "Sandbox",
      description: `Could not open ${path}: ${formatRpcError(error)}`,
      variant: "error",
      icon: "circle-exclamation",
    });
  }
}

const DEFAULT_STATUS: SandboxStatusPayload = {
  enabled: false,
  initialized: false,
  readOnly: false,
  sessionGrantCount: 0,
  projectPath: "",
  globalPath: "",
  projectConfigExists: false,
  globalConfigExists: false,
  summary: "Checking sandbox status...",
  details: "",
  auditLog: [],
  logPath: "",
  logExists: false,
  settings: DEFAULT_SETTINGS_SNAPSHOT,
  globalSettings: DEFAULT_SETTINGS_SNAPSHOT,
  companions: [],
};

function asToastVariant(value: unknown): "default" | "success" | "error" {
  if (value === "success") return "success";
  if (value === "error") return "error";
  return "default";
}

function notifyIcon(variant: unknown): IconName {
  if (variant === "error") return "circle-exclamation";
  if (variant === "warning") return "warning";
  return "lock";
}

function pillLabel(current: SandboxStatusPayload): string {
  const base = !current.enabled
    ? "Sandbox (off)"
    : current.readOnly
      ? "Read-only"
      : "Sandbox";
  return current.sessionGrantCount > 0 ? `${base} · ${current.sessionGrantCount} temp` : base;
}

function toggleLabel(enabled: boolean): string {
  return enabled ? "Disable sandbox" : "Enable sandbox";
}

function pillDetail(current: SandboxStatusPayload): string {
  if (!current.enabled) return "Disabled";
  if (current.readOnly) return "Read-only";
  return current.initialized ? "OS enforced" : "Hooks only";
}

function summarizeAuditCounts(entries: AuditEntry[]) {
  let allowed = 0;
  let blocked = 0;
  let shell = 0;
  for (const entry of entries) {
    if (isAllowedAction(entry.action)) allowed++;
    else blocked++;
    if (entry.kind === "shell") shell++;
  }
  return { all: entries.length, allowed, blocked, shell };
}

const PALETTE = {
  safe: { color: "#3f8f5b", rgb: "63, 143, 91" },
  caution: { color: "#c28a2b", rgb: "194, 138, 43" },
  danger: { color: "#d0605e", rgb: "185, 74, 72" },
  info: { color: "#8a99ad", rgb: "130, 145, 165" },
} as const;

const ACTIVITY_OUTCOME_STYLES = {
  blocked: {
    bg: `rgba(${PALETTE.danger.rgb}, 0.08)`,
    border: `rgba(${PALETTE.danger.rgb}, 0.25)`,
    badge: PALETTE.danger.color,
  },
  allowed: {
    bg: `rgba(${PALETTE.safe.rgb}, 0.08)`,
    border: `rgba(${PALETTE.safe.rgb}, 0.25)`,
    badge: PALETTE.safe.color,
  },
} as const;

const SEGMENT_TONES = {
  safe: {
    bg: `rgba(${PALETTE.safe.rgb}, 0.16)`,
    border: `rgba(${PALETTE.safe.rgb}, 0.55)`,
    color: PALETTE.safe.color,
  },
  caution: {
    bg: `rgba(${PALETTE.caution.rgb}, 0.16)`,
    border: `rgba(${PALETTE.caution.rgb}, 0.55)`,
    color: PALETTE.caution.color,
  },
  open: {
    bg: `rgba(${PALETTE.danger.rgb}, 0.16)`,
    border: `rgba(${PALETTE.danger.rgb}, 0.55)`,
    color: PALETTE.danger.color,
  },
  neutral: { bg: "var(--surface-raised-base)", border: "var(--border-strong-base)", color: "inherit" },
} as const;

const BADGE_TONES = {
  safe: {
    color: PALETTE.safe.color,
    bg: `rgba(${PALETTE.safe.rgb}, 0.14)`,
    border: `rgba(${PALETTE.safe.rgb}, 0.35)`,
  },
  caution: {
    color: PALETTE.caution.color,
    bg: `rgba(${PALETTE.caution.rgb}, 0.14)`,
    border: `rgba(${PALETTE.caution.rgb}, 0.35)`,
  },
  danger: {
    color: PALETTE.danger.color,
    bg: `rgba(${PALETTE.danger.rgb}, 0.14)`,
    border: `rgba(${PALETTE.danger.rgb}, 0.35)`,
  },
  neutral: {
    color: "inherit",
    bg: "var(--surface-raised-base)",
    border: "var(--border-weak-base)",
  },
} as const;

type BadgeTone = keyof typeof BADGE_TONES;
type SegmentTone = keyof typeof SEGMENT_TONES;

const ITEM_CARD_STYLE = {
  padding: "12px",
  "border-radius": "8px",
  border: "1px solid var(--border-weak-base)",
  background: "var(--surface-base)",
} as const;

function StatusBadge(props: { tone: BadgeTone; label: string; dot?: boolean }) {
  const palette = () => BADGE_TONES[props.tone];
  return (
    <span
      style={{
        display: "inline-flex",
        "align-items": "center",
        gap: "5px",
        "font-size": "11px",
        padding: "2px 8px",
        "border-radius": "999px",
        color: palette().color,
        background: palette().bg,
        border: `1px solid ${palette().border}`,
        "font-weight": 600,
        "white-space": "nowrap",
      }}
    >
      {props.dot ? (
        <span
          style={{
            width: "6px",
            height: "6px",
            "border-radius": "999px",
            background: palette().color,
            "flex-shrink": 0,
          }}
        />
      ) : null}
      {props.label}
    </span>
  );
}

function InfoTip(props: { ui: GuiPluginContext["ui"]; text: string }) {
  const icon = props.ui.Icon ? (
    <props.ui.Icon name="info" size="small" />
  ) : (
    <span style={{ "font-size": "11px", "font-weight": 600 }}>?</span>
  );
  const trigger = (
    <span
      tabindex="0"
      role="note"
      aria-label={props.text}
      style={{
        display: "inline-flex",
        "align-items": "center",
        "justify-content": "center",
        opacity: 0.6,
        cursor: "help",
        "vertical-align": "middle",
      }}
    >
      {icon}
    </span>
  );
  return props.ui.Tooltip ? (
    <props.ui.Tooltip value={props.text}>{trigger}</props.ui.Tooltip>
  ) : (
    trigger
  );
}

function StatPill(props: { label: string; value: string; tone?: BadgeTone; action?: JSX.Element }) {
  const dotColor = () =>
    props.tone && props.tone !== "neutral" ? BADGE_TONES[props.tone].color : undefined;
  return (
    <div
      style={{
        flex: "1 1 130px",
        padding: "8px 12px",
        "border-radius": "8px",
        border: "1px solid var(--border-weak-base)",
        background: "var(--surface-base)",
        display: "flex",
        "justify-content": "space-between",
        "align-items": "center",
        gap: "8px",
      }}
    >
      <div style={{ display: "flex", "flex-direction": "column", gap: "2px" }}>
        <div style={{ "font-size": "11px", opacity: 0.68 }}>{props.label}</div>
        <div
          style={{
            display: "flex",
            "align-items": "center",
            gap: "6px",
            "font-size": "13px",
            "font-weight": 600,
          }}
        >
          {dotColor() ? (
            <span
              style={{
                width: "7px",
                height: "7px",
                "border-radius": "999px",
                background: dotColor(),
                "flex-shrink": 0,
              }}
            />
          ) : null}
          <span>{props.value}</span>
        </div>
      </div>
      {props.action ?? null}
    </div>
  );
}

function CardHeader(props: {
  ui: GuiPluginContext["ui"];
  icon?: IconName;
  title: string;
  description?: string;
  badge?: { tone: BadgeTone; label: string; dot?: boolean };
  tip?: string;
  actions?: JSX.Element;
}) {
  return (
    <div
      style={{
        display: "flex",
        "justify-content": "space-between",
        "align-items": "flex-start",
        gap: "12px",
        "flex-wrap": "wrap",
      }}
    >
      <div style={{ flex: "1 1 240px" }}>
        <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
          {props.icon && props.ui.Icon ? (
            <span style={{ display: "inline-flex", opacity: 0.85 }}>
              <props.ui.Icon name={props.icon} size="normal" />
            </span>
          ) : null}
          <div style={{ "font-weight": 600, "font-size": "14px" }}>{props.title}</div>
          {props.badge ? (
            <StatusBadge tone={props.badge.tone} label={props.badge.label} dot={props.badge.dot} />
          ) : null}
          {props.tip ? <InfoTip ui={props.ui} text={props.tip} /> : null}
        </div>
        {props.description ? (
          <div style={{ "font-size": "12px", opacity: 0.72, "line-height": "1.45", "margin-top": "3px" }}>
            {props.description}
          </div>
        ) : null}
      </div>
      {props.actions !== undefined ? (
        <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
          {props.actions}
        </div>
      ) : null}
    </div>
  );
}

function SegmentedControl<T extends string>(props: {
  value: T;
  disabled?: boolean;
  options: readonly { value: T; label: string; tone?: SegmentTone }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      style={{
        display: "inline-flex",
        gap: "3px",
        padding: "2px",
        "border-radius": "8px",
        border: "1px solid var(--border-weak-base)",
        background: "var(--surface-base)",
      }}
    >
      <For each={props.options}>
        {(opt) => {
          const active = () => props.value === opt.value;
          const t = SEGMENT_TONES[opt.tone ?? "neutral"];
          return (
            <button
              type="button"
              disabled={props.disabled}
              aria-pressed={active()}
              onClick={() => {
                if (!active()) props.onChange(opt.value);
              }}
              style={{
                padding: "4px 10px",
                "border-radius": "6px",
                "font-size": "12px",
                border: active() ? `1px solid ${t.border}` : "1px solid transparent",
                background: active() ? t.bg : "transparent",
                color: active() ? t.color : "inherit",
                opacity: active() ? 1 : 0.75,
                "font-weight": active() ? 600 : 400,
                cursor: props.disabled ? "default" : "pointer",
                "white-space": "nowrap",
              }}
            >
              {opt.label}
            </button>
          );
        }}
      </For>
    </div>
  );
}

function SettingsCard(props: {
  id?: string;
  border?: string;
  background?: string;
  children?: JSX.Element;
}) {
  return (
    <div
      id={props.id}
      style={{
        border: props.border ?? "1px solid var(--border-weak-base)",
        ...(props.background ? { background: props.background } : {}),
        "border-radius": "10px",
        padding: "16px",
        display: "flex",
        "flex-direction": "column",
        gap: "12px",
      }}
    >
      {props.children}
    </div>
  );
}

function SettingRow(props: {
  ui?: GuiPluginContext["ui"];
  id?: string;
  title: string;
  description?: string;
  tip?: string;
  divided?: boolean;
  children?: unknown;
}) {
  return (
    <div
      id={props.id}
      style={{
        display: "flex",
        "justify-content": "space-between",
        "align-items": "center",
        "font-size": "13px",
        gap: "12px",
        "flex-wrap": "wrap",
        ...(props.divided
          ? { "padding-top": "10px", "border-top": "1px solid var(--border-weak-base)" }
          : {}),
      }}
    >
      <div style={{ flex: "1 1 240px" }}>
        <div style={{ display: "flex", "align-items": "center", gap: "6px", "font-weight": 500 }}>
          <span>{props.title}</span>
          {props.tip && props.ui ? <InfoTip ui={props.ui} text={props.tip} /> : null}
        </div>
        {props.description ? (
          <div style={{ "font-size": "12px", opacity: 0.72, "line-height": "1.4", "margin-top": "2px" }}>
            {props.description}
          </div>
        ) : null}
      </div>
      {props.children !== undefined ? (
        <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
          {props.children as never}
        </div>
      ) : null}
    </div>
  );
}

function SettingsSwitchRow(props: {
  ui: GuiPluginContext["ui"];
  id?: string;
  title: string;
  description: string;
  tip?: string;
  label?: string;
  divided?: boolean;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <SettingRow
      ui={props.ui}
      id={props.id}
      title={props.title}
      description={props.description}
      tip={props.tip}
      divided={props.divided}
    >
      <props.ui.Switch
        label={props.label ?? props.title}
        hideLabel
        checked={props.checked}
        disabled={props.disabled}
        onChange={props.onChange}
      />
    </SettingRow>
  );
}

function AdvancedDrawer(props: {
  ui: GuiPluginContext["ui"];
  label: string;
  open: boolean;
  onToggle: () => void;
  badge?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <div style={{ "padding-top": "10px", "border-top": "1px solid var(--border-weak-base)" }}>
      <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
        <props.ui.Button
          variant="ghost"
          size="small"
          icon={props.open ? "chevron-down" : "chevron-right"}
          onClick={props.onToggle}
        >
          {props.label}
        </props.ui.Button>
        {props.badge ?? null}
      </div>

      {props.open ? (
        <div style={{ display: "flex", "flex-direction": "column", gap: "10px", "margin-top": "10px" }}>
          {props.children}
        </div>
      ) : null}
    </div>
  );
}

function PolicyListEditorView(props: {
  ui: GuiPluginContext["ui"];
  monoFont: string;
  title: string;
  description: string;
  tip?: string;
  inputLabel?: string;
  placeholder: string;
  emptyText: string;
  divided?: boolean;
  splitPattern?: RegExp;
  busy: () => boolean;
  items: () => string[];
  onSave: (next: string[]) => boolean | Promise<boolean>;
}) {
  const [draft, setDraft] = createSignal("");
  const addItem = async () => {
    if (props.busy()) return;
    const raw = draft().trim();
    if (!raw) return;
    const entries = raw
      .split(props.splitPattern ?? /[,\n]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (entries.length === 0) return;
    const current = props.items();
    const merged = [...current];
    let added = false;
    for (const val of entries) {
      if (!merged.includes(val)) {
        merged.push(val);
        added = true;
      }
    }
    if (!added) {
      setDraft("");
      return;
    }
    const saved = await props.onSave(merged);
    if (saved !== false) {
      setDraft("");
    }
  };
  return (
    <SettingRow
      ui={props.ui}
      title={props.title}
      description={props.description}
      tip={props.tip}
      divided={props.divided}
    >
      <div
        style={{
          display: "flex",
          "flex-direction": "column",
          gap: "6px",
          width: "320px",
          "max-width": "100%",
          "box-sizing": "border-box",
        }}
      >
        <div
          style={{
            "max-height": "116px",
            "overflow-y": "auto",
            display: "flex",
            "flex-direction": "column",
            gap: "2px",
            padding: "6px 8px",
            background: "var(--surface-base)",
            border: "1px solid var(--border-weak-base)",
            "border-radius": "6px",
            "box-sizing": "border-box",
          }}
        >
          {props.items().length === 0 ? (
            <div style={{ opacity: "0.6", "font-size": "12px", padding: "2px 0" }}>
              {props.emptyText}
            </div>
          ) : (
            <For each={props.items()}>
              {(item) => (
                <div
                  style={{
                    display: "flex",
                    "align-items": "center",
                    "justify-content": "space-between",
                    gap: "8px",
                    "min-height": "24px",
                  }}
                >
                  <span
                    style={{
                      "font-family": props.monoFont,
                      "font-size": "12px",
                      "word-break": "break-all",
                      flex: "1",
                      "min-width": "0",
                    }}
                  >
                    {item}
                  </span>
                  <props.ui.Button
                    variant="ghost"
                    size="small"
                    aria-label={`Remove ${item}`}
                    disabled={props.busy()}
                    onClick={() =>
                      void props.onSave(props.items().filter((entry) => entry !== item))
                    }
                  >
                    ×
                  </props.ui.Button>
                </div>
              )}
            </For>
          )}
        </div>
        <div
          style={{
            display: "flex",
            "align-items": "center",
            gap: "6px",
            width: "100%",
            "box-sizing": "border-box",
          }}
        >
          <div style={{ flex: "1", "min-width": "0" }}>
            <props.ui.TextInput
              label={props.inputLabel ?? `Add ${props.title}`}
              placeholder={props.placeholder}
              value={draft()}
              disabled={props.busy()}
              onInput={setDraft}
              onSubmit={() => void addItem()}
            />
          </div>
          <props.ui.Button
            variant="neutral"
            size="small"
            disabled={props.busy()}
            onClick={() => void addItem()}
          >
            Add
          </props.ui.Button>
        </div>
      </div>
    </SettingRow>
  );
}

function ActivityLogViewerView(props: {
  ui: GuiPluginContext["ui"];
  monoFont: string;
  status: () => SandboxStatusPayload;
  busy: () => boolean;
  showRefresh?: boolean;
  onRefresh: () => void;
  onClear: () => void;
  onOpenLog: (href: string) => void;
}) {
  const [logFilter, setLogFilter] = createSignal<"all" | "allowed" | "blocked" | "shell">("all");
  const [keyword, setKeyword] = createSignal("");
  const counts = () => summarizeAuditCounts(props.status().auditLog);
  const filteredLog = () => {
    const entries = [...props.status().auditLog].reverse();
    const filter = logFilter();
    const query = keyword().trim().toLowerCase();
    return entries.filter((e) => {
      if (filter === "allowed" && !isAllowedAction(e.action)) return false;
      if (filter === "blocked" && isAllowedAction(e.action)) return false;
      if (filter === "shell" && e.kind !== "shell") return false;
      if (!query) return true;
      return (
        e.target.toLowerCase().includes(query) ||
        e.kind.toLowerCase().includes(query) ||
        e.action.toLowerCase().includes(query) ||
        (e.detail ?? "").toLowerCase().includes(query)
      );
    });
  };

  return (
    <div style={{ display: "flex", "flex-direction": "column", gap: "8px", width: "100%" }}>
      <div
        style={{
          display: "flex",
          "justify-content": "space-between",
          "align-items": "center",
          "flex-wrap": "wrap",
          gap: "8px",
        }}
      >
        <SegmentedControl
          value={logFilter()}
          options={[
            { value: "all", label: `All (${counts().all})` },
            { value: "allowed", label: `Allowed (${counts().allowed})`, tone: "safe" },
            { value: "blocked", label: `Blocked (${counts().blocked})`, tone: "open" },
            { value: "shell", label: `Shell (${counts().shell})`, tone: "caution" },
          ]}
          onChange={setLogFilter}
        />
        <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
          {props.showRefresh ? (
            <props.ui.Button
              variant="neutral"
              size="small"
              icon="refresh"
              disabled={props.busy()}
              onClick={props.onRefresh}
            >
              Refresh
            </props.ui.Button>
          ) : null}
          <props.ui.Button
            variant="ghost"
            size="small"
            disabled={props.busy() || counts().all === 0}
            onClick={props.onClear}
          >
            Clear log
          </props.ui.Button>
        </div>
      </div>
      <div style={{ width: "100%", "max-width": "420px" }}>
        <props.ui.TextInput
          label="Filter sandbox log"
          placeholder="Search activity log..."
          value={keyword()}
          onInput={setKeyword}
        />
      </div>
      {props.status().logPath ? (
        <div
          style={{
            display: "flex",
            "align-items": "center",
            "justify-content": "space-between",
            gap: "8px",
            "flex-wrap": "wrap",
          }}
        >
          <div
            style={{
              "font-size": "11px",
              opacity: "0.7",
              "font-family": props.monoFont,
              "word-break": "break-all",
            }}
          >
            {`Log file: ${props.status().logPath}`}
          </div>
          <props.ui.Button
            variant="ghost"
            size="small"
            onClick={() => props.onOpenLog(props.status().logPath!)}
          >
            Open log file
          </props.ui.Button>
        </div>
      ) : null}
      <div
        style={{
          height: "220px",
          overflow: "auto",
          display: "flex",
          "flex-direction": "column",
          gap: "4px",
          "font-family": props.monoFont,
          "font-size": "11px",
        }}
      >
        {filteredLog().length === 0 ? (
          <div style={{ opacity: "0.65", padding: "4px 0" }}>
            No matching sandbox log entries.
          </div>
        ) : (
          <For each={filteredLog()}>
            {(entry) => {
              const allowed = isAllowedAction(entry.action);
              const outStyle = allowed ? ACTIVITY_OUTCOME_STYLES.allowed : ACTIVITY_OUTCOME_STYLES.blocked;
              return (
                <div
                  style={{
                    padding: "5px 8px",
                    "border-radius": "6px",
                    background: outStyle.bg,
                    border: `1px solid ${outStyle.border}`,
                    "border-left": `3px solid ${outStyle.badge}`,
                  }}
                >
                  <span style={{ opacity: "0.7" }}>
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>{" "}
                  <strong style={{ color: outStyle.badge }}>[{entry.action}]</strong>{" "}
                  <span>{entry.kind}: {entry.target}{entry.detail ? ` — ${entry.detail}` : ""}</span>
                </div>
              );
            }}
          </For>
        )}
      </div>
    </div>
  );
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseAuditLog(value: unknown): AuditEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((entry) => ({
    timestamp: typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
    kind:
      entry.kind === "read" ||
      entry.kind === "write" ||
      entry.kind === "domain" ||
      entry.kind === "shell"
        ? entry.kind
        : "read",
    target: typeof entry.target === "string" ? entry.target : "",
    action:
      entry.action === "allowed" ||
      entry.action === "once" ||
      entry.action === "always" ||
      entry.action === "rejected"
        ? entry.action
        : "denied",
    ...(typeof entry.detail === "string" ? { detail: entry.detail } : {}),
  }));
}

function parseSettingsSnapshot(rawSettings: Record<string, unknown>) {
  const persistAlwaysTo: PersistScope =
    rawSettings.persistAlwaysTo === "project" || rawSettings.persistAlwaysTo === "global"
      ? rawSettings.persistAlwaysTo
      : "session";

  return {
    enabled: rawSettings.enabled !== false,
    sandboxUserShell: rawSettings.sandboxUserShell !== false,
    enableAccessRequestTool: rawSettings.enableAccessRequestTool === true,
    showBubble: rawSettings.showBubble !== false,
    showHeaderButton: rawSettings.showHeaderButton !== false,
    loadProjectConfig: rawSettings.loadProjectConfig !== false,
    persistAlwaysTo,
    networkDisabled: rawSettings.networkDisabled === true,
    allowLocalBinding: rawSettings.allowLocalBinding === true,
    allowAllUnixSockets: rawSettings.allowAllUnixSockets === true,
    allowSSHAgentSocket: rawSettings.allowSSHAgentSocket === true,
    sshProxy: rawSettings.sshProxy !== false,
    filesystemDisabled: rawSettings.filesystemDisabled === true,
    denyMandatoryCwdFiles: rawSettings.denyMandatoryCwdFiles !== false,
    allowedDomains: stringList(rawSettings.allowedDomains),
    deniedDomains: stringList(rawSettings.deniedDomains),
    allowedPorts: parseAllowedPorts(rawSettings.allowedPorts) ?? [],
    allowUnixSockets: stringList(rawSettings.allowUnixSockets),
    allowRead: stringList(rawSettings.allowRead),
    denyRead: stringList(rawSettings.denyRead),
    allowWrite: stringList(rawSettings.allowWrite),
    denyWrite: stringList(rawSettings.denyWrite),
    ignoreViolations: stringList(rawSettings.ignoreViolations),
  };
}

function parseCompanions(value: unknown): SandboxStatusPayload["companions"] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((comp) => ({
    id: comp.id as CompanionPluginId,
    packageName: typeof comp.packageName === "string" ? comp.packageName : "",
    title: typeof comp.title === "string" ? comp.title : "",
    summary: typeof comp.summary === "string" ? comp.summary : "",
    recommendation: typeof comp.recommendation === "string" ? comp.recommendation : "",
    repoUrl: typeof comp.repoUrl === "string" ? comp.repoUrl : "",
    npmUrl: typeof comp.npmUrl === "string" ? comp.npmUrl : "",
    installed: comp.installed === true,
    active: comp.active === true,
    pendingRestart: comp.pendingRestart === true,
    ...(typeof comp.failedError === "string" ? { failedError: comp.failedError } : {}),
    ...(typeof comp.installedVersion === "string" ? { installedVersion: comp.installedVersion } : {}),
    ...(typeof comp.latestVersion === "string" ? { latestVersion: comp.latestVersion } : {}),
    ...(typeof comp.updateAvailable === "boolean" ? { updateAvailable: comp.updateAvailable } : {}),
  }));
}

function parseSelfUpdate(value: unknown): PluginUpdateInfo | undefined {
  if (!isRecord(value) || typeof value.id !== "string") return undefined;
  return {
    id: value.id as TriadPluginId,
    packageName: typeof value.packageName === "string" ? value.packageName : "",
    title: typeof value.title === "string" ? value.title : "",
    updateAvailable: value.updateAvailable === true,
    ...(typeof value.installedVersion === "string" ? { installedVersion: value.installedVersion } : {}),
    ...(typeof value.latestVersion === "string" ? { latestVersion: value.latestVersion } : {}),
    ...(typeof value.checkedAt === "number" ? { checkedAt: value.checkedAt } : {}),
  };
}

function parseStatusResponse(raw: Record<string, unknown>): SandboxStatusPayload {
  const rawSettings = isRecord(raw.settings) ? raw.settings : {};
  const rawGlobal = isRecord(raw.globalSettings) ? raw.globalSettings : rawSettings;
  const selfUpdate = parseSelfUpdate(raw.selfUpdate);

  return {
    enabled: raw.enabled === true,
    initialized: raw.initialized === true,
    readOnly: raw.readOnly === true,
    sessionGrantCount: typeof raw.sessionGrantCount === "number" ? raw.sessionGrantCount : 0,
    projectPath: typeof raw.projectPath === "string" ? raw.projectPath : "",
    globalPath: typeof raw.globalPath === "string" ? raw.globalPath : "",
    projectConfigExists: raw.projectConfigExists === true,
    globalConfigExists: raw.globalConfigExists === true,
    summary: typeof raw.summary === "string" ? raw.summary : "",
    details: typeof raw.details === "string" ? raw.details : "",
    auditLog: parseAuditLog(raw.auditLog),
    logPath: typeof raw.logPath === "string" ? raw.logPath : "",
    logExists: raw.logExists === true,
    settings: parseSettingsSnapshot(rawSettings),
    globalSettings: parseSettingsSnapshot(rawGlobal),
    companions: parseCompanions(raw.companions),
    ...(selfUpdate ? { selfUpdate } : {}),
  };
}

function isAllowedAction(action: AuditEntry["action"]): boolean {
  return action === "allowed" || action === "once" || action === "always";
}

function formatAuditLines(entries: AuditEntry[]): string {
  if (entries.length === 0) return "No sandbox activity recorded yet.";
  return entries
    .slice(-10)
    .reverse()
    .map((entry) => {
      const time = new Date(entry.timestamp).toLocaleTimeString();
      return `${time} [${entry.action}] ${entry.kind} ${entry.target}${entry.detail ? ` (${entry.detail})` : ""}`;
    })
    .join("\n");
}

const LOCK_CLOSED_SVG =
  `<svg id="opencode-sandbox-lock-closed" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">` +
  `<rect x="3" y="7.5" width="10" height="6.5" rx="1.5" stroke="${PALETTE.safe.color}" stroke-width="1.5"/>` +
  `<path d="M5.25 7.5V5.25a2.75 2.75 0 0 1 5.5 0V7.5" stroke="${PALETTE.safe.color}" stroke-width="1.5" stroke-linecap="round"/>` +
  `</svg>`;

const LOCK_OPEN_SVG =
  `<svg id="opencode-sandbox-lock-open" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">` +
  `<rect x="3" y="7.5" width="10" height="6.5" rx="1.5" stroke="${PALETTE.danger.color}" stroke-width="1.5"/>` +
  `<path d="M5.25 7.5V5.25a2.75 2.75 0 0 1 5.3-1" stroke="${PALETTE.danger.color}" stroke-width="1.5" stroke-linecap="round"/>` +
  `</svg>`;

const TITLEBAR_PILL_CSS = `
button:has(#opencode-sandbox-lock-closed),
button:has(#opencode-sandbox-lock-closed) *,
button[aria-label^="Sandbox active"],
button[aria-label^="Sandbox active"] *,
button[title^="Sandbox active"],
button[title^="Sandbox active"] * {
  color: #3f8f5b !important;
}
button:has(#opencode-sandbox-lock-closed),
button[aria-label^="Sandbox active"],
button[title^="Sandbox active"] {
  background-color: rgba(63, 143, 91, 0.12) !important;
  border-color: rgba(63, 143, 91, 0.28) !important;
}
button:has(#opencode-sandbox-lock-closed):hover,
button[aria-label^="Sandbox active"]:hover,
button[title^="Sandbox active"]:hover {
  background-color: rgba(63, 143, 91, 0.20) !important;
}
button:has(#opencode-sandbox-lock-open),
button:has(#opencode-sandbox-lock-open) *,
button[aria-label^="Sandbox disabled"],
button[aria-label^="Sandbox disabled"] *,
button[title^="Sandbox disabled"],
button[title^="Sandbox disabled"] * {
  color: #b94a48 !important;
}
button:has(#opencode-sandbox-lock-open),
button[aria-label^="Sandbox disabled"],
button[title^="Sandbox disabled"] {
  background-color: rgba(185, 74, 72, 0.12) !important;
  border-color: rgba(185, 74, 72, 0.28) !important;
}
button:has(#opencode-sandbox-lock-open):hover,
button[aria-label^="Sandbox disabled"]:hover,
button[title^="Sandbox disabled"]:hover {
  background-color: rgba(185, 74, 72, 0.20) !important;
}
`;

export default Plugin.define({
  icons: {
    lockClosed: LOCK_CLOSED_SVG,
    lockOpen: LOCK_OPEN_SVG,
  },
  setup(ctx) {
    const [status, setStatus] = createSignal<SandboxStatusPayload>(DEFAULT_STATUS);
    const [busy, setBusy] = createSignal(false);
    const [networkAdvancedOpen, setNetworkAdvancedOpen] = createSignal(false);
    const [advancedConfigOpen, setAdvancedConfigOpen] = createSignal(false);
    const [logsExpanded, setLogsExpanded] = createSignal(false);
    const activeSettings = () => status().globalSettings;

    const preStyle = {
      "white-space": "pre-wrap" as const,
      "word-break": "break-word" as const,
      "font-family": ctx.appearance.font("mono"),
      "font-size": "12px",
      margin: "0",
    };

    const showRpcError = (action: string, error: unknown): void => {
      if (ctx.signal.aborted) return;
      ctx.toast.show({
        title: "Sandbox",
        description: `Failed to ${action}: ${formatRpcError(error)}`,
        variant: "error",
        icon: "circle-exclamation",
      });
    };

    // The server's default location can be home-based (Desktop); route RPCs to
    // the mounted session's directory so paths and state resolve per project.
    const rpcOptions = () => {
      const directory = ctx.sessions.current()?.directory;
      return directory ? { location: { directory } } : {};
    };

    const refreshStatus = async (notifyOnError = false): Promise<void> => {
      const requestedDirectory = ctx.sessions.current()?.directory;
      try {
        const raw = await ctx.client.rpc(SandboxRpc).status({}, rpcOptions());
        if (ctx.signal.aborted || !isRecord(raw)) return;
        // Drop responses for a directory the session has already left, so a
        // slow reply cannot overwrite the state of the project we switched to.
        if (ctx.sessions.current()?.directory !== requestedDirectory) return;
        setStatus(parseStatusResponse(raw));
      } catch (error) {
        if (notifyOnError) showRpcError("read sandbox status", error);
      }
    };

    const runAction = async (label: string, fn: () => Promise<void>): Promise<void> => {
      if (busy()) return;
      setBusy(true);
      try {
        await fn();
      } catch (error) {
        showRpcError(label, error);
      } finally {
        setBusy(false);
      }
    };

    const toggleSandbox = () =>
      runAction("toggle sandbox", async () => {
        const requestedDirectory = ctx.sessions.current()?.directory;
        const raw = await ctx.client.rpc(SandboxRpc).toggle({}, rpcOptions());
        if (ctx.signal.aborted || ctx.sessions.current()?.directory !== requestedDirectory) return;
        const res = isRecord(raw) ? raw : {};
        setStatus((prev) => ({
          ...prev,
          enabled: res.enabled === true,
          readOnly: res.enabled === true ? prev.readOnly : false,
        }));
        await refreshStatus();
      });

    const toggleReadOnly = () =>
      runAction("toggle read-only mode", async () => {
        if (!status().enabled) return;
        const requestedDirectory = ctx.sessions.current()?.directory;
        const raw = await ctx.client.rpc(SandboxRpc).setReadOnly({}, rpcOptions());
        if (ctx.signal.aborted || ctx.sessions.current()?.directory !== requestedDirectory) return;
        const res = isRecord(raw) ? raw : {};
        setStatus((prev) => ({ ...prev, readOnly: res.readOnly === true }));
      });

    const resetSessionGrants = () =>
      runAction("clear session grants", async () => {
        const requestedDirectory = ctx.sessions.current()?.directory;
        await ctx.client.rpc(SandboxRpc).resetSession({}, rpcOptions());
        if (ctx.signal.aborted || ctx.sessions.current()?.directory !== requestedDirectory) return;
        setStatus((prev) => ({ ...prev, sessionGrantCount: 0 }));
      });

    const updateSettings = async (patch: Record<string, unknown>): Promise<boolean> => {
      let saved = false;
      await runAction("save sandbox settings", async () => {
        const raw = await ctx.client.rpc(SandboxRpc).updateSettings(
          {
            scope: "global",
            ...patch,
          },
          rpcOptions(),
        );
        if (isRecord(raw) && raw.ok === false) {
          ctx.toast.show({
            title: "Sandbox",
            description:
              typeof raw.message === "string" ? raw.message : "Failed to save sandbox settings.",
            variant: "error",
            icon: "circle-exclamation",
          });
        } else {
          saved = true;
        }
        await refreshStatus();
      });
      return saved;
    };

    const openGlobalConfig = () => openGlobalConfigPath(status().globalPath, ctx);

    const companions = () => status().companions ?? [];
    const missingCompanions = () => companions().filter((c) => !c.installed);
    const outdatedPlugins = () => getOutdatedPlugins(status());

    const heroBadge = (): { label: string; tone: BadgeTone } => {
      const s = status();
      if (!s.enabled) return { label: "Disabled", tone: "danger" };
      if (s.readOnly) return { label: "Read-only", tone: "caution" };
      return { label: "Protected", tone: "safe" };
    };

    const advancedNetworkCount = () => {
      const s = activeSettings();
      let count = 0;
      if (s.allowedPorts.length > 0) count++;
      if (s.allowLocalBinding) count++;
      if (s.allowAllUnixSockets) count++;
      if (s.allowUnixSockets.length > 0) count++;
      if (!s.sshProxy) count++;
      if (s.allowSSHAgentSocket) count++;
      return count;
    };

    const installCompanion = (id: CompanionPluginId | "all", label: string) =>
      runAction(label, async () => {
        await ctx.client.rpc(SandboxRpc).installCompanion({ id }, rpcOptions());
        await refreshStatus();
      });

    const checkPluginUpdates = () =>
      runAction("check for plugin updates", async () => {
        const res = (await ctx.client.rpc(SandboxRpc).checkUpdates({}, rpcOptions())) as {
          updatesAvailable?: number;
        };
        await refreshStatus();
        if (res?.updatesAvailable === 0) {
          ctx.toast.show({
            title: "Sandbox",
            description: "All installed security plugins are up to date.",
          });
        }
      });

    const updateSecurityPlugin = (id: TriadPluginId | "all", label: string) =>
      runAction(label, async () => {
        await ctx.client.rpc(SandboxRpc).updatePlugin({ id }, rpcOptions());
        await refreshStatus();
      });

    const PolicyListEditor = (props: {
      title: string;
      description: string;
      tip?: string;
      inputLabel?: string;
      placeholder: string;
      emptyText: string;
      divided?: boolean;
      splitPattern?: RegExp;
      items: () => string[];
      onSave: (next: string[]) => boolean | Promise<boolean>;
    }) => (
      <PolicyListEditorView
        ui={ctx.ui}
        monoFont={ctx.appearance.font("mono")}
        busy={busy}
        title={props.title}
        description={props.description}
        tip={props.tip}
        inputLabel={props.inputLabel}
        placeholder={props.placeholder}
        emptyText={props.emptyText}
        divided={props.divided}
        splitPattern={props.splitPattern}
        items={props.items}
        onSave={props.onSave}
      />
    );

    const clearAuditLog = () =>
      runAction("clear sandbox log", async () => {
        const requestedDirectory = ctx.sessions.current()?.directory;
        await ctx.client.rpc(SandboxRpc).clearLog({}, rpcOptions());
        if (ctx.signal.aborted || ctx.sessions.current()?.directory !== requestedDirectory) return;
        setStatus((prev) => ({ ...prev, auditLog: [] }));
      });

    const ActivityLogViewer = (props: { showRefresh?: boolean }) => (
      <ActivityLogViewerView
        ui={ctx.ui}
        monoFont={ctx.appearance.font("mono")}
        status={status}
        busy={busy}
        showRefresh={props.showRefresh}
        onRefresh={() => void refreshStatus(true)}
        onClear={() => void clearAuditLog()}
        onOpenLog={(href) => ctx.links.open({ href, exact: true })}
      />
    );

    const openStatusDialog = (initialTab: "overview" | "log" = "overview"): void => {
      void refreshStatus(true);
      const [activeTab, setActiveTab] = createSignal<"overview" | "log">(initialTab);
      ctx.dialogs.open((dialog) => (
        <ctx.ui.Dialog
          title={
            !status().enabled
              ? "Sandbox: disabled"
              : status().readOnly
                ? "Sandbox: read-only"
                : "Sandbox: active"
          }
          description={status().summary || undefined}
          size="large"
          footer={
            <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
              <ctx.ui.Button
                variant="neutral"
                disabled={busy()}
                onClick={() => void refreshStatus(true)}
              >
                Refresh
              </ctx.ui.Button>
              <ctx.ui.Button
                variant="neutral"
                disabled={busy() || !status().enabled}
                onClick={() => void toggleReadOnly()}
              >
                {status().readOnly ? "Disable read-only" : "Read-only"}
              </ctx.ui.Button>
              {status().sessionGrantCount > 0 ? (
                <ctx.ui.Button
                  variant="neutral"
                  disabled={busy()}
                  onClick={() => void resetSessionGrants()}
                >
                  Clear grants ({status().sessionGrantCount})
                </ctx.ui.Button>
              ) : null}
              <ctx.ui.Button
                variant={status().enabled ? "neutral" : "contrast"}
                disabled={busy()}
                onClick={() => void toggleSandbox()}
              >
                {toggleLabel(status().enabled)}
              </ctx.ui.Button>
              <ctx.ui.Button variant="ghost" onClick={dialog.close}>
                Close
              </ctx.ui.Button>
            </div>
          }
        >
          <div style={{ display: "flex", "flex-direction": "column", gap: "12px" }}>
            <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
              <ctx.ui.Button
                variant={activeTab() === "overview" ? "contrast" : "ghost"}
                size="small"
                onClick={() => setActiveTab("overview")}
              >
                Overview
              </ctx.ui.Button>
              <ctx.ui.Button
                variant={activeTab() === "log" ? "contrast" : "ghost"}
                size="small"
                onClick={() => setActiveTab("log")}
              >
                {`Activity Log (${status().auditLog.length})`}
              </ctx.ui.Button>
            </div>
            {activeTab() === "overview" ? (
              <>
                <pre style={preStyle}>
                  {status().details || "No sandbox status details available."}
                </pre>
                <div>
                  <div style={{ "font-weight": "600", "margin-bottom": "4px" }}>
                    Recent Activity
                  </div>
                  <pre style={preStyle}>{formatAuditLines(status().auditLog)}</pre>
                </div>
              </>
            ) : (
              <ActivityLogViewer />
            )}
          </div>
        </ctx.ui.Dialog>
      ));
    };

    const unsubscribeNotify = ctx.client.rpc(SandboxRpc).events.on("notify", (event) => {
      const payload = extractNotifyPayload(event, ctx.sessions.current()?.directory);
      if (!payload) return;
      ctx.toast.show({
        title: payload.title,
        description: payload.message,
        variant: asToastVariant(payload.variant),
        icon: notifyIcon(payload.variant),
      });
      void refreshStatus();
    });

    // Refresh sandbox state whenever the active workspace directory changes.
    createEffect(() => {
      void ctx.sessions.current()?.directory;
      // Reset first so a click while the refetch is in flight cannot act on
      // the previous project's paths or existence state.
      setStatus(DEFAULT_STATUS);
      void refreshStatus();
    });

    ctx.add(ComposerPill, {
      id: "sandbox",
      show: () => {
        const current = status();
        if (current.settings.showBubble === false) return undefined;
        const missing = (current.companions ?? []).filter((c) => !c.installed);
        return {
          icon: current.enabled ? ("lock" as const) : ctx.icons.lockOpen,
          tone: current.enabled ? ("success" as const) : ("danger" as const),
          label: pillLabel(current),
          title: current.summary || pillLabel(current),
          rows: [
            ...(missing.length > 0
              ? [
                  {
                    id: "companions-missing",
                    label: `Install ${missing.map((c) => c.title).join(" & ")}`,
                    icon: "warning" as const,
                    tone: "warning" as const,
                    run: () => ctx.layout.settings(ctx.id),
                  },
                ]
              : []),
            {
              id: "toggle",
              label: toggleLabel(current.enabled),
              icon: current.enabled ? ("warning" as const) : ("lock" as const),
              tone: current.enabled ? ("warning" as const) : ("success" as const),
              run: () => void toggleSandbox(),
            },
            ...(current.enabled
              ? [
                  {
                    id: "readonly",
                    label: current.readOnly ? "Disable read-only mode" : "Enable read-only mode",
                    icon: "lock" as const,
                    detail: current.readOnly ? "On" : "Off",
                    run: () => void toggleReadOnly(),
                  },
                ]
              : []),
            ...(current.sessionGrantCount > 0
              ? [
                  {
                    id: "reset",
                    label: "Clear session grants",
                    icon: "refresh" as const,
                    detail: `${current.sessionGrantCount} active`,
                    run: () => void resetSessionGrants(),
                  },
                ]
              : []),
            {
              id: "status",
              label: "View rules & status",
              icon: "info" as const,
              detail: pillDetail(current),
              run: () => openStatusDialog("overview"),
            },
            {
              id: "log",
              label: "View activity log",
              icon: "file-document" as const,
              detail: `${current.auditLog.length} entries`,
              run: () => openStatusDialog("log"),
            },
            {
              id: "settings",
              label: "Sandbox settings...",
              icon: "settings-gear" as const,
              run: () => ctx.layout.settings(ctx.id),
            },
          ],
        };
      },
    });

    ctx.add(Style, TITLEBAR_PILL_CSS);

    ctx.add(TitlebarItem, () => {
      const current = status();
      if (current.settings.showHeaderButton === false) return undefined;
      return {
        id: "sandbox",
        label: pillLabel(current),
        title: current.enabled
          ? `Sandbox active${current.summary ? ` — ${current.summary}` : " (click to disable)"}`
          : "Sandbox disabled (click to enable)",
        icon: current.enabled ? ctx.icons.lockClosed : ctx.icons.lockOpen,
        busy: busy(),
        run: () => void toggleSandbox(),
      };
    });

    ctx.add(SettingsPage, {
      id: ctx.id,
      title: "Sandbox",
      icon: "lock",
      entries: [
        { id: "enabled", title: "Enable sandbox", description: "Protect files, terminal commands, and internet access" },
        { id: "user-shell", title: "Protect your terminal commands", description: "Apply sandbox rules to user shell commands" },
        { id: "persist", title: "Remember Allow always choices", description: "Where Allow always writes new rules" },
        { id: "network-policies", title: "Internet access", description: "Control allowed and blocked websites" },
        { id: "filesystem-policies", title: "File access", description: "Control readable, writable, and protected folders" },
        { id: "show-bubble", title: "Show prompt bubble", description: "Show the Sandbox bubble above the prompt input" },
        { id: "show-header-button", title: "Show header toggle button", description: "Show the Sandbox toggle button in the window header" },
      ],
      render: () => {
        const refreshBtn = (
          <ctx.ui.Button
            variant="neutral"
            size="small"
            icon="refresh"
            disabled={busy()}
            onClick={() => void refreshStatus(true)}
          >
            Refresh
          </ctx.ui.Button>
        );
        return (
          <div style={{ display: "flex", "flex-direction": "column", gap: "14px", padding: "12px 0" }}>
            {/* 1. Status Hero */}
            <SettingsCard>
              <CardHeader
                ui={ctx.ui}
                icon="lock"
                title="Sandbox"
                badge={{ ...heroBadge(), dot: true }}
                description="Protects your files, terminal commands, and internet access from unintended AI actions."
                actions={
                  <>
                    <ctx.ui.Button
                      variant="neutral"
                      size="small"
                      icon="info"
                      onClick={() => openStatusDialog("overview")}
                    >
                      View rules
                    </ctx.ui.Button>
                    {ctx.ui.Tooltip ? (
                      <ctx.ui.Tooltip value="Refresh sandbox status">{refreshBtn}</ctx.ui.Tooltip>
                    ) : (
                      refreshBtn
                    )}
                  </>
                }
              />

              <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
                <StatPill
                  label="Protection mode"
                  value={pillDetail(status())}
                  tone={heroBadge().tone}
                />
                <StatPill
                  label="Internet sandbox"
                  value={
                    !activeSettings().enabled
                      ? "Off"
                      : activeSettings().networkDisabled
                        ? "Unrestricted"
                        : "Protected"
                  }
                  tone={
                    !activeSettings().enabled || activeSettings().networkDisabled
                      ? "danger"
                      : "safe"
                  }
                />
                <StatPill
                  label="Temporary approvals"
                  value={
                    status().sessionGrantCount > 0
                      ? `${status().sessionGrantCount} active`
                      : "None"
                  }
                  tone={status().sessionGrantCount > 0 ? "caution" : "neutral"}
                  action={
                    status().sessionGrantCount > 0 ? (
                      <ctx.ui.Button
                        variant="ghost"
                        size="small"
                        disabled={busy()}
                        onClick={() => void resetSessionGrants()}
                      >
                        Clear
                      </ctx.ui.Button>
                    ) : undefined
                  }
                />
              </div>

              <SettingsSwitchRow
                ui={ctx.ui}
                id="enabled"
                title="Enable sandbox"
                description="Limit which folders, terminal commands, and websites OpenCode can access."
                checked={activeSettings().enabled}
                disabled={busy()}
                divided
                onChange={(checked) => void updateSettings({ enabled: checked })}
              />

              {status().enabled ? (
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="Read-only mode (this session)"
                  description="Temporarily block all file edits without changing your saved settings."
                  label="Read-only mode"
                  checked={status().readOnly}
                  disabled={busy()}
                  divided
                  onChange={() => void toggleReadOnly()}
                />
              ) : null}

              {activeSettings().enabled ? (
                <>
                  <SettingsSwitchRow
                    ui={ctx.ui}
                    id="user-shell"
                    title="Also protect your terminal commands"
                    description="Apply the same safety rules when you run interactive shell commands inside OpenCode."
                    label="Sandbox user shell"
                    checked={activeSettings().sandboxUserShell}
                    disabled={busy()}
                    divided
                    onChange={(checked) => void updateSettings({ sandboxUserShell: checked })}
                  />
                  <SettingRow
                    ui={ctx.ui}
                    id="persist"
                    title='Remember "Allow always" choices'
                    description='Choose whether clicking "Allow always" on a permission prompt lasts only for this session or is saved permanently.'
                    tip="Global rules are saved to ~/.config/opencode/sandbox.json and apply across future sessions."
                    divided
                  >
                    <ctx.ui.Select
                      label="Persist Allow always to"
                      options={[
                        { value: "session", label: "This session only" },
                        { value: "global", label: "Permanently (~/.config/opencode/sandbox.json)" },
                      ]}
                      value={activeSettings().persistAlwaysTo}
                      disabled={busy()}
                      onChange={(value: string) => {
                        if (value === "global" || value === "session") {
                          void updateSettings({ persistAlwaysTo: value });
                        }
                      }}
                    />
                  </SettingRow>
                </>
              ) : null}
            </SettingsCard>

            {activeSettings().enabled ? (
              <>
                {/* 2. Internet Access */}
                <SettingsCard id="network-policies">
                  <CardHeader
                    ui={ctx.ui}
                    icon="globe"
                    title="Internet Access"
                    badge={
                      activeSettings().networkDisabled
                        ? { label: "Unrestricted", tone: "danger", dot: true }
                        : { label: "Protected", tone: "safe", dot: true }
                    }
                    description="Control which websites and network services OpenCode and shell commands can reach."
                  />

                  <SettingsSwitchRow
                    ui={ctx.ui}
                    title="Enable network sandbox"
                    description="Ask before connecting to unlisted websites. Turn off to allow unrestricted internet access."
                    checked={!activeSettings().networkDisabled}
                    disabled={busy()}
                    divided
                    onChange={(checked) => void updateSettings({ networkDisabled: !checked })}
                  />

                  <PolicyListEditor
                    title="Allowed websites"
                    inputLabel="Add Allowed domains"
                    description="Websites allowed without prompting (supports wildcards like *.npmjs.org)."
                    tip="Enter a domain name like api.github.com and press Enter. You can also paste comma-separated domains."
                    placeholder="e.g. api.github.com or *.npmjs.org"
                    emptyText="No allowed websites configured (will ask first)"
                    divided
                    items={() => activeSettings().allowedDomains}
                    onSave={(allowedDomains) => updateSettings({ allowedDomains })}
                  />

                  <PolicyListEditor
                    title="Blocked websites"
                    inputLabel="Add Denied domains"
                    description="Websites that are always blocked without prompting."
                    placeholder="e.g. evil.example"
                    emptyText="No blocked websites configured"
                    divided
                    items={() => activeSettings().deniedDomains}
                    onSave={(deniedDomains) => updateSettings({ deniedDomains })}
                  />

                  {/* Advanced Network Options */}
                  <AdvancedDrawer
                    ui={ctx.ui}
                    label="Advanced network options (ports, local servers & SSH)"
                    open={networkAdvancedOpen()}
                    onToggle={() => setNetworkAdvancedOpen((prev) => !prev)}
                    badge={
                      advancedNetworkCount() > 0 ? (
                        <StatusBadge tone="caution" label={`${advancedNetworkCount()} customized`} />
                      ) : undefined
                    }
                  >
                    <>
                      <PolicyListEditor
                          title="Allowed ports"
                          inputLabel="Add Allowed ports"
                          description="Limit outbound connections to specific TCP ports (1–65535). Leave empty to allow any port."
                          tip="For example, add 443 to allow HTTPS only, or 3000 for a local dev service."
                          placeholder="e.g. 443 or 3000"
                          emptyText="All ports allowed"
                          items={() => activeSettings().allowedPorts.map(String)}
                          onSave={(entries) => {
                            const parsed = parseAllowedPorts(entries);
                            if (!parsed) {
                              ctx.toast.show({
                                title: "Sandbox",
                                description: `Invalid port in "${entries.join(", ")}" (must be integers from 1 to 65535)`,
                                variant: "error",
                                icon: "circle-exclamation",
                              });
                              return false;
                            }
                            return updateSettings({ allowedPorts: parsed });
                          }}
                        />
                        <SettingsSwitchRow
                          ui={ctx.ui}
                          title="Allow local network ports"
                          label="Allow local port binding"
                          description="Let sandboxed apps listen on localhost ports (e.g. starting a local web server)."
                          checked={activeSettings().allowLocalBinding}
                          disabled={busy()}
                          divided
                          onChange={(checked) => void updateSettings({ allowLocalBinding: checked })}
                        />
                        <SettingsSwitchRow
                          ui={ctx.ui}
                          title="Allow all local sockets (Unix)"
                          label="Allow all Unix sockets"
                          description="Allow access to any local Unix background socket on your machine."
                          tip="Prefer adding individual socket paths below unless a tool requires broad socket access."
                          checked={activeSettings().allowAllUnixSockets}
                          disabled={busy()}
                          divided
                          onChange={(checked) => void updateSettings({ allowAllUnixSockets: checked })}
                        />
                        <PolicyListEditor
                          title="Allowed local sockets"
                          inputLabel="Add Allowed Unix sockets"
                          description="Specific Unix socket paths permitted inside the sandbox."
                          placeholder="e.g. /var/run/docker.sock"
                          emptyText="No specific sockets configured"
                          divided
                          splitPattern={/\n+/}
                          items={() => activeSettings().allowUnixSockets}
                          onSave={(allowUnixSockets) => updateSettings({ allowUnixSockets })}
                        />
                        <SettingsSwitchRow
                          ui={ctx.ui}
                          title="Route SSH through sandbox"
                          label="SSH proxy"
                          description="Keep Git and SSH connections inside the sandbox network proxy."
                          tip="Proxies outbound SSH traffic through the sandbox SOCKS5 proxy so domain rules still apply."
                          checked={activeSettings().sshProxy}
                          disabled={busy()}
                          divided
                          onChange={(checked) => void updateSettings({ sshProxy: checked })}
                        />
                        <SettingsSwitchRow
                          ui={ctx.ui}
                          title="Allow SSH agent forwarding"
                          label="Allow SSH agent socket"
                          description="Let Git use your SSH keys without exposing the private key files themselves."
                          tip="Forwards SSH_AUTH_SOCK into the sandbox."
                          checked={activeSettings().allowSSHAgentSocket}
                          disabled={busy()}
                          divided
                          onChange={(checked) => void updateSettings({ allowSSHAgentSocket: checked })}
                        />
                    </>
                  </AdvancedDrawer>
                </SettingsCard>

                {/* 3. File Access */}
                <SettingsCard id="filesystem-policies">
                  <CardHeader
                    ui={ctx.ui}
                    icon="folder"
                    title="File Access"
                    badge={
                      status().readOnly
                        ? { label: "Read-only", tone: "caution", dot: true }
                        : activeSettings().filesystemDisabled
                          ? { label: "Unrestricted", tone: "danger", dot: true }
                          : { label: "Protected", tone: "safe", dot: true }
                    }
                    description="Control which folders and files OpenCode and terminal commands can read or change."
                  />

                  <SettingsSwitchRow
                    ui={ctx.ui}
                    title="Enable filesystem sandbox"
                    description="Enforce folder and file limits in shell commands. Turn off for unrestricted file access."
                    checked={!activeSettings().filesystemDisabled}
                    disabled={busy()}
                    divided
                    onChange={(checked) => void updateSettings({ filesystemDisabled: !checked })}
                  />

                  <PolicyListEditor
                    title="Folders allowed to read"
                    inputLabel="Add Allowed read paths"
                    description="Extra folders and patterns readable without asking."
                    placeholder="e.g. ~/.config or /opt/data"
                    emptyText="No extra readable folders configured"
                    divided
                    splitPattern={/\n+/}
                    items={() => activeSettings().allowRead}
                    onSave={(allowRead) => updateSettings({ allowRead })}
                  />

                  <PolicyListEditor
                    title="Protected folders (never read)"
                    inputLabel="Add Denied read paths"
                    description="Private folders kept hidden unless overridden by a more specific allowed folder."
                    placeholder="e.g. ~/.ssh or ~/.aws"
                    emptyText="No hidden folders configured"
                    divided
                    splitPattern={/\n+/}
                    items={() => activeSettings().denyRead}
                    onSave={(denyRead) => updateSettings({ denyRead })}
                  />

                  <PolicyListEditor
                    title="Folders allowed to edit"
                    inputLabel="Add Allowed write paths"
                    description="Folders writable without asking (also grants read access)."
                    placeholder="e.g. . or /tmp"
                    emptyText="No writable folders configured"
                    divided
                    splitPattern={/\n+/}
                    items={() => activeSettings().allowWrite}
                    onSave={(allowWrite) => updateSettings({ allowWrite })}
                  />

                  <PolicyListEditor
                    title="Protected files (never edit)"
                    inputLabel="Add Denied write paths"
                    description="Sensitive files that can never be changed (always takes priority over allowed folders)."
                    placeholder="e.g. .env or *.pem"
                    emptyText="No protected file patterns configured"
                    divided
                    splitPattern={/\n+/}
                    items={() => activeSettings().denyWrite}
                    onSave={(denyWrite) => updateSettings({ denyWrite })}
                  />

                  <SettingsSwitchRow
                    ui={ctx.ui}
                    title="Protect project config & dotfiles"
                    label="Deny mandatory CWD dotfiles"
                    description="Block edits to sensitive project dotfiles like .gitconfig, .bashrc, and .mcp.json."
                    tip="Prevents code or tools from silently altering startup scripts or tool configs in your workspace root."
                    checked={activeSettings().denyMandatoryCwdFiles}
                    disabled={busy()}
                    divided
                    onChange={(checked) => void updateSettings({ denyMandatoryCwdFiles: checked })}
                  />
                </SettingsCard>
              </>
            ) : null}

            {/* 4. Activity Log */}
            {status().logExists ? (
              <SettingsCard>
                <div
                  style={{
                    display: "flex",
                    "justify-content": "space-between",
                    "align-items": "center",
                    gap: "12px",
                    "flex-wrap": "wrap",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setLogsExpanded((v) => !v)}
                    style={{
                      display: "flex",
                      "align-items": "center",
                      gap: "8px",
                      background: "transparent",
                      border: "none",
                      padding: 0,
                      color: "inherit",
                      cursor: "pointer",
                      "text-align": "left",
                    }}
                  >
                    <span style={{ "font-size": "12px", opacity: 0.7 }}>{logsExpanded() ? "▾" : "▸"}</span>
                    {ctx.ui.Icon ? (
                      <span style={{ display: "inline-flex", opacity: 0.85 }}>
                        <ctx.ui.Icon name="console" size="normal" />
                      </span>
                    ) : null}
                    <span style={{ "font-weight": 600, "font-size": "14px" }}>Activity Log</span>
                    <StatusBadge tone="neutral" label={`${status().auditLog.length} events`} />
                  </button>
                  <ctx.ui.Button
                    variant="neutral"
                    size="small"
                    icon={logsExpanded() ? "chevron-down" : "chevron-right"}
                    onClick={() => setLogsExpanded((v) => !v)}
                  >
                    {logsExpanded() ? "Hide log" : "View log"}
                  </ctx.ui.Button>
                </div>
                {logsExpanded() ? <ActivityLogViewer showRefresh /> : null}
              </SettingsCard>
            ) : null}

            {/* 5. Display & Controls (identical across all 3 plugins) */}
            <SettingsCard>
              <CardHeader
                ui={ctx.ui}
                icon="appearance"
                title="Display & Controls"
                description="Choose where quick shortcuts appear in OpenCode and manage configuration files."
              />

              <SettingsSwitchRow
                ui={ctx.ui}
                id="show-bubble"
                title="Show prompt bubble"
                description="Show the Sandbox status bubble above the prompt box to quickly toggle protection or view logs."
                checked={activeSettings().showBubble}
                disabled={busy()}
                divided
                onChange={(checked) => void updateSettings({ showBubble: checked })}
              />

              <SettingsSwitchRow
                ui={ctx.ui}
                id="show-header-button"
                title="Show header toggle button"
                description="Show the Sandbox button in the window header to quickly enable or disable protection."
                checked={activeSettings().showHeaderButton}
                disabled={busy()}
                divided
                onChange={(checked) => void updateSettings({ showHeaderButton: checked })}
              />

              <SettingRow
                title="Configuration file"
                description={status().globalPath || "~/.config/opencode/sandbox.json"}
                divided
              >
                {status().globalPath ? (
                  <ctx.ui.Button
                    variant="neutral"
                    size="small"
                    icon="open-file"
                    onClick={() => void openGlobalConfig()}
                  >
                    Open sandbox.json
                  </ctx.ui.Button>
                ) : null}
              </SettingRow>

              {/* Advanced settings drawer */}
              <AdvancedDrawer
                ui={ctx.ui}
                label="Advanced configuration options"
                open={advancedConfigOpen()}
                onToggle={() => setAdvancedConfigOpen((prev) => !prev)}
              >
                <>
                  <SettingsSwitchRow
                      ui={ctx.ui}
                      title="Load per-project sandbox.json"
                      label="Load project sandbox.json"
                      description="Allow projects to add stricter rules via .opencode/sandbox.json (projects can never weaken global safety)."
                      tip="Global-only setting. Even when enabled, project files cannot disable the sandbox or relax denied paths."
                      checked={activeSettings().loadProjectConfig}
                      disabled={busy()}
                      onChange={(checked) => void updateSettings({ loadProjectConfig: checked })}
                    />
                    {activeSettings().enabled ? (
                      <>
                        <SettingsSwitchRow
                          ui={ctx.ui}
                          title="Let AI request access via tool"
                          label="Enable sandbox_request_access tool"
                          description="Expose sandbox_status and sandbox_request_access tools so the AI can formally ask for extra access."
                          checked={activeSettings().enableAccessRequestTool}
                          disabled={busy()}
                          divided
                          onChange={(checked) => void updateSettings({ enableAccessRequestTool: checked })}
                        />
                        <PolicyListEditor
                          title="Ignored violations"
                          inputLabel="Add Ignored violations"
                          description="Silence known harmless OS sandbox warnings for specific commands and paths."
                          tip="Format: command: /path/to/ignore (for example, git: /tmp/git-lock)."
                          placeholder="e.g. git: /tmp/git-lock"
                          emptyText="No ignored violations configured"
                          divided
                          splitPattern={/\n+/}
                          items={() => activeSettings().ignoreViolations}
                          onSave={(ignoreViolations) => updateSettings({ ignoreViolations })}
                        />
                      </>
                    ) : null}
                </>
              </AdvancedDrawer>
            </SettingsCard>

            {/* 6. OpenCode Security Suite (identical across all 3 plugins) */}
            {companions().length > 0 ? (
              <SettingsCard
                border={
                  missingCompanions().length > 0
                    ? `1px solid rgba(${PALETTE.caution.rgb}, 0.45)`
                    : undefined
                }
                background={
                  missingCompanions().length > 0
                    ? `rgba(${PALETTE.caution.rgb}, 0.05)`
                    : undefined
                }
              >
                <CardHeader
                  ui={ctx.ui}
                  icon="shield"
                  title="OpenCode Security Suite"
                  badge={
                    missingCompanions().length === 0
                      ? { label: "Complete (3/3)", tone: "safe", dot: true }
                      : { label: `${3 - missingCompanions().length}/3 installed`, tone: "caution" }
                  }
                  description={
                    missingCompanions().length > 0
                      ? "Sandbox protects built-in file, terminal, and web tools. Add the companion plugins below to also sandbox MCP servers and block websearch, redirect, and secret leaks."
                      : "All three companion security plugins are installed and working together."
                  }
                  actions={
                    <>
                      <ctx.ui.Button
                        variant="neutral"
                        size="small"
                        disabled={busy()}
                        onClick={() => void checkPluginUpdates()}
                      >
                        Check Updates
                      </ctx.ui.Button>
                      {status().selfUpdate?.updateAvailable ? (
                        <ctx.ui.Button
                          variant="contrast"
                          size="small"
                          disabled={busy()}
                          onClick={() =>
                            void updateSecurityPlugin("opencode-sandbox", "update opencode-sandbox")
                          }
                        >
                          Update Sandbox (v{status().selfUpdate?.latestVersion})
                        </ctx.ui.Button>
                      ) : null}
                      {outdatedPlugins().length > 1 ? (
                        <ctx.ui.Button
                          variant="contrast"
                          size="small"
                          disabled={busy()}
                          onClick={() => void updateSecurityPlugin("all", "update all security plugins")}
                        >
                          Update All
                        </ctx.ui.Button>
                      ) : null}
                      {missingCompanions().length > 1 ? (
                        <ctx.ui.Button
                          variant="contrast"
                          size="small"
                          disabled={busy()}
                          onClick={() => void installCompanion("all", "install companion plugins")}
                        >
                          Install Both
                        </ctx.ui.Button>
                      ) : null}
                    </>
                  }
                />

                <div style={{ display: "flex", "flex-direction": "column", gap: "8px" }}>
                  <For each={companions()}>
                    {(comp) => {
                      const badge: { label: string; tone: BadgeTone } = comp.failedError
                        ? { label: "Failed", tone: "danger" }
                        : comp.pendingRestart
                          ? { label: "Restart OpenCode", tone: "caution" }
                          : comp.installed
                            ? { label: "Installed", tone: "safe" }
                            : { label: "Not installed", tone: "caution" };
                      return (
                        <div
                          style={{
                            ...ITEM_CARD_STYLE,
                            display: "flex",
                            "justify-content": "space-between",
                            "align-items": "center",
                            gap: "12px",
                            "flex-wrap": "wrap",
                          }}
                        >
                          <div style={{ flex: "1 1 260px" }}>
                            <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
                              <strong style={{ "font-size": "13px" }}>{comp.title}</strong>
                              <StatusBadge tone={badge.tone} label={badge.label} dot />
                              {comp.installedVersion ? (
                                <span style={{ "font-size": "11px", opacity: 0.6 }}>
                                  v{comp.installedVersion}
                                </span>
                              ) : null}
                            </div>
                            <div style={{ "font-size": "12px", opacity: 0.78, "margin-top": "3px", "line-height": "1.4" }}>
                              {comp.installed ? comp.summary : comp.recommendation}
                            </div>
                            {comp.failedError ? (
                              <div style={{ "font-size": "11px", color: PALETTE.danger.color, "margin-top": "3px" }}>
                                {comp.failedError}
                              </div>
                            ) : null}
                          </div>
                          <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
                            {comp.updateAvailable && comp.latestVersion ? (
                              <ctx.ui.Button
                                variant="contrast"
                                size="small"
                                disabled={busy()}
                                onClick={() =>
                                  void updateSecurityPlugin(comp.id, `update ${comp.title}`)
                                }
                              >
                                Update to v{comp.latestVersion}
                              </ctx.ui.Button>
                            ) : null}
                            <ctx.ui.Button
                              variant="neutral"
                              size="small"
                              icon="github"
                              onClick={() => void ctx.system.openExternal(comp.repoUrl)}
                            >
                              GitHub
                            </ctx.ui.Button>
                            <ctx.ui.Button
                              variant="neutral"
                              size="small"
                              icon="cube"
                              onClick={() => void ctx.system.openExternal(comp.npmUrl)}
                            >
                              npm
                            </ctx.ui.Button>
                            {!comp.installed ? (
                              <ctx.ui.Button
                                variant="contrast"
                                size="small"
                                disabled={busy()}
                                onClick={() => void installCompanion(comp.id, `install ${comp.title}`)}
                              >
                                Install {comp.title}
                              </ctx.ui.Button>
                            ) : null}
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </SettingsCard>
            ) : null}

            {/* 7. Links */}
            <ctx.ui.SettingsSection title="Links">
              <For each={SANDBOX_LINKS}>
                {(link) => (
                  <ctx.ui.SettingsRow title={link.title} description={link.description}>
                    <ctx.ui.Button
                      variant="neutral"
                      icon={link.icon}
                      onClick={() => ctx.system.openExternal(link.url)}
                    >
                      {link.label}
                    </ctx.ui.Button>
                  </ctx.ui.SettingsRow>
                )}
              </For>
            </ctx.ui.SettingsSection>
          </div>
        );
      },
    });

    ctx.add(Command, () => ({
      id: "toggle",
      title: toggleLabel(status().enabled),
      description: "Toggle OS-level sandbox on or off for this session",
      group: "Sandbox",
      section: "session" as const,
      bind: "alt+s",
      run: () => void toggleSandbox(),
    }));

    ctx.add(Command, () => ({
      id: "readonly",
      title: status().readOnly ? "Disable sandbox read-only mode" : "Enable sandbox read-only mode",
      description: "Temporarily block all file writes for this session",
      group: "Sandbox",
      section: "session" as const,
      enabled: status().enabled,
      run: () => void toggleReadOnly(),
    }));

    ctx.add(Command, () => ({
      id: "reset",
      title: "Clear sandbox session grants",
      description: "Revoke all temporary session-only sandbox allowances",
      group: "Sandbox",
      section: "session" as const,
      enabled: status().sessionGrantCount > 0,
      run: () => void resetSessionGrants(),
    }));

    ctx.add(Command, {
      id: "status",
      title: "Sandbox status & audit log",
      description: "Show sandbox configuration, rules, and recent access log",
      group: "Sandbox",
      section: "session",
      run: () => openStatusDialog("overview"),
    });

    ctx.add(Command, {
      id: "log",
      title: "Sandbox activity log",
      description: "View allowed, blocked, and OS-sandboxed actions",
      group: "Sandbox",
      section: "session",
      run: () => openStatusDialog("log"),
    });

    ctx.add(Command, {
      id: "settings",
      title: "Sandbox settings",
      description: "Open sandbox settings page",
      group: "Sandbox",
      section: "session",
      run: () => ctx.layout.settings(ctx.id),
    });

    return () => {
      unsubscribeNotify();
    };
  },
});
