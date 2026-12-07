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
import { createEffect, createSignal, For } from "solid-js";
import {
  DEFAULT_SETTINGS_SNAPSHOT,
  extractNotifyPayload,
  formatRpcError,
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
    ? "Sandbox off"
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

function SettingsSwitchRow(props: {
  ui: GuiPluginContext["ui"];
  id?: string;
  title: string;
  description: string;
  label?: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <props.ui.SettingsRow id={props.id} title={props.title} description={props.description}>
      <props.ui.Switch
        label={props.label ?? props.title}
        hideLabel
        checked={props.checked}
        disabled={props.disabled}
        onChange={props.onChange}
      />
    </props.ui.SettingsRow>
  );
}

function PolicyListEditorView(props: {
  ui: GuiPluginContext["ui"];
  monoFont: string;
  title: string;
  description: string;
  placeholder: string;
  emptyText: string;
  busy: () => boolean;
  items: () => string[];
  onSave: (next: string[]) => boolean | Promise<boolean>;
}) {
  const [draft, setDraft] = createSignal("");
  const addItem = async () => {
    if (props.busy()) return;
    const val = draft().trim();
    if (!val) return;
    const current = props.items();
    if (current.includes(val)) {
      setDraft("");
      return;
    }
    const saved = await props.onSave([...current, val]);
    if (saved !== false) {
      setDraft("");
    }
  };
  return (
    <props.ui.SettingsRow title={props.title} description={props.description}>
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
            background: "rgba(128, 128, 128, 0.05)",
            border: "1px solid var(--border-weak-base, rgba(128,128,128,0.22))",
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
              label={`Add ${props.title}`}
              placeholder={props.placeholder}
              value={draft()}
              disabled={props.busy()}
              onInput={setDraft}
              onSubmit={() => void addItem()}
            />
          </div>
          <props.ui.Button
            variant="neutral"
            disabled={props.busy()}
            onClick={() => void addItem()}
          >
            Add
          </props.ui.Button>
        </div>
      </div>
    </props.ui.SettingsRow>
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
        <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
          <props.ui.Button
            variant={logFilter() === "all" ? "contrast" : "neutral"}
            size="small"
            onClick={() => setLogFilter("all")}
          >
            {`All (${counts().all})`}
          </props.ui.Button>
          <props.ui.Button
            variant={logFilter() === "allowed" ? "contrast" : "neutral"}
            size="small"
            onClick={() => setLogFilter("allowed")}
          >
            {`Allowed (${counts().allowed})`}
          </props.ui.Button>
          <props.ui.Button
            variant={logFilter() === "blocked" ? "contrast" : "neutral"}
            size="small"
            onClick={() => setLogFilter("blocked")}
          >
            {`Blocked (${counts().blocked})`}
          </props.ui.Button>
          <props.ui.Button
            variant={logFilter() === "shell" ? "contrast" : "neutral"}
            size="small"
            onClick={() => setLogFilter("shell")}
          >
            {`Shell (${counts().shell})`}
          </props.ui.Button>
        </div>
        <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
          {props.showRefresh ? (
            <props.ui.Button
              variant="neutral"
              size="small"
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
          placeholder="Filter by keyword..."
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
          "max-height": "340px",
          "overflow-y": "auto",
          display: "flex",
          "flex-direction": "column",
          gap: "4px",
          padding: "8px",
          background: "rgba(128, 128, 128, 0.05)",
          border: "1px solid var(--border-weak-base, rgba(128,128,128,0.22))",
          "border-radius": "6px",
        }}
      >
        {filteredLog().length === 0 ? (
          <div style={{ opacity: "0.6", "font-size": "12px", padding: "4px 0" }}>
            No matching sandbox log entries.
          </div>
        ) : (
          <For each={filteredLog()}>
            {(entry) => {
              const allowed = isAllowedAction(entry.action);
              return (
                <div
                  style={{
                    display: "flex",
                    "align-items": "baseline",
                    gap: "8px",
                    "font-family": props.monoFont,
                    "font-size": "12px",
                    padding: "3px 4px",
                    "border-bottom": "1px solid rgba(128,128,128,0.12)",
                  }}
                >
                  <span style={{ opacity: "0.6", "flex-shrink": "0" }}>
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                  <span
                    style={{
                      color: allowed ? "#3f8f5b" : "#b94a48",
                      "font-weight": "600",
                      "flex-shrink": "0",
                    }}
                  >
                    {entry.action}
                  </span>
                  <span style={{ opacity: "0.75", "flex-shrink": "0" }}>{entry.kind}</span>
                  <span style={{ "word-break": "break-all", flex: "1" }}>{entry.target}</span>
                  {entry.detail ? (
                    <span style={{ opacity: "0.65", "flex-shrink": "0" }}>{entry.detail}</span>
                  ) : null}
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

function parseStatusResponse(raw: Record<string, unknown>): SandboxStatusPayload {
  const rawSettings = isRecord(raw.settings) ? raw.settings : {};
  const rawGlobal = isRecord(raw.globalSettings) ? raw.globalSettings : rawSettings;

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
  '<svg id="opencode-sandbox-lock-closed" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">' +
  '<rect x="3" y="7.5" width="10" height="6.5" rx="1.5" stroke="#3f8f5b" stroke-width="1.5"/>' +
  '<path d="M5.25 7.5V5.25a2.75 2.75 0 0 1 5.5 0V7.5" stroke="#3f8f5b" stroke-width="1.5" stroke-linecap="round"/>' +
  "</svg>";

const LOCK_OPEN_SVG =
  '<svg id="opencode-sandbox-lock-open" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">' +
  '<rect x="3" y="7.5" width="10" height="6.5" rx="1.5" stroke="#b94a48" stroke-width="1.5"/>' +
  '<path d="M5.25 7.5V5.25a2.75 2.75 0 0 1 5.3-1" stroke="#b94a48" stroke-width="1.5" stroke-linecap="round"/>' +
  "</svg>";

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

    const openProjectConfig = () => {
      const current = status();
      const session = ctx.sessions.current();
      const href =
        current.projectPath ||
        (session?.directory
          ? `${session.directory}/.opencode/sandbox.json`
          : "");
      if (!href) return;
      const open = () => ctx.links.open({ href, session, exact: true });
      if (current.projectConfigExists) {
        open();
        return;
      }
      ctx.dialogs.open((dialog) => (
        <ctx.ui.Dialog
          title="Create project sandbox.json?"
          description="This project has no sandbox.json yet. Create an empty one?"
          footer={
            <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
              <ctx.ui.Button
                variant="contrast"
                disabled={busy()}
                onClick={() => {
                  void runAction("create project sandbox.json", async () => {
                    const raw = await ctx.client
                      .rpc(SandboxRpc)
                      .createProjectConfig({}, rpcOptions());
                    if (ctx.signal.aborted) return;
                    const res = isRecord(raw) ? raw : {};
                    dialog.close();
                    // A failed write leaves no file to open; the server's
                    // error notify already surfaced the failure as a toast.
                    if (res.failed !== true) open();
                    await refreshStatus();
                    if (res.created === false && res.failed !== true) {
                      ctx.toast.show({
                        title: "Sandbox",
                        description:
                          typeof res.message === "string"
                            ? res.message
                            : "Project sandbox.json already exists.",
                      });
                    }
                  });
                }}
              >
                Create & open
              </ctx.ui.Button>
              <ctx.ui.Button variant="ghost" onClick={dialog.close}>
                Cancel
              </ctx.ui.Button>
            </div>
          }
        >
          <div style={{ display: "flex", "flex-direction": "column", gap: "12px" }}>
            <div>
              An empty config keeps sandbox settings for this project only;
              every setting falls back to its default until you change it.
            </div>
            <pre style={preStyle}>{href}</pre>
          </div>
        </ctx.ui.Dialog>
      ));
    };

    const PolicyListEditor = (props: {
      title: string;
      description: string;
      placeholder: string;
      emptyText: string;
      items: () => string[];
      onSave: (next: string[]) => boolean | Promise<boolean>;
    }) => (
      <PolicyListEditorView
        ui={ctx.ui}
        monoFont={ctx.appearance.font("mono")}
        busy={busy}
        title={props.title}
        description={props.description}
        placeholder={props.placeholder}
        emptyText={props.emptyText}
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
      show: (input) => {
        const current = status();
        if (current.settings.showBubble === false) return undefined;
        const session = input.session;
        const projectHref =
          current.projectPath ||
          (session?.directory ? `${session.directory}/.opencode/sandbox.json` : "");
        return {
          icon: current.enabled ? "lock" : ctx.icons.lockOpen,
          tone: current.enabled ? "success" : "danger",
          label: pillLabel(current),
          title: current.summary || pillLabel(current),
          rows: [
            {
              id: "toggle",
              label: toggleLabel(current.enabled),
              icon: current.enabled ? "warning" : "lock",
              tone: current.enabled ? "warning" : "success",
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
              icon: "info",
              detail: pillDetail(current),
              run: () => openStatusDialog("overview"),
            },
            {
              id: "log",
              label: "View activity log",
              icon: "file-document",
              detail: `${current.auditLog.length} entries`,
              run: () => openStatusDialog("log"),
            },
            {
              id: "settings",
              label: "Sandbox settings...",
              icon: "settings-gear",
              run: () => ctx.layout.settings(ctx.id),
            },
            ...(projectHref
              ? [
                  {
                    id: "open-project",
                    label: "Open project sandbox.json",
                    icon: "file-document" as const,
                    run: () => openProjectConfig(),
                  },
                ]
              : []),
            ...(current.globalConfigExists && current.globalPath
              ? [
                  {
                    id: "open-global",
                    label: "Open global sandbox.json",
                    icon: "file-document" as const,
                    run: () => ctx.links.open({ href: current.globalPath, session, exact: true }),
                  },
                ]
              : []),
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
        { id: "enabled", title: "Enable sandbox", description: "Protect files and network access" },
        { id: "user-shell", title: "Sandbox user shell", description: "Apply sandbox rules to user shell commands" },
        { id: "persist", title: "Persist approvals to", description: "Where Allow always writes new rules" },
        { id: "show-bubble", title: "Show prompt bubble", description: "Show the Sandbox bubble above the prompt input" },
        { id: "show-header-button", title: "Show header toggle button", description: "Show the Sandbox toggle button in the window header" },
      ],
      render: () => (
        <ctx.ui.SettingsLayout
          title="Sandbox"
          description="OS-level sandboxing and native permission controls for OpenCode."
        >
          <ctx.ui.SettingsSection title="Runtime">
            <SettingsSwitchRow
              ui={ctx.ui}
              id="enabled"
              title="Enable sandbox"
              description="Enforce filesystem and network policies for tools and shell commands."
              checked={activeSettings().enabled}
              disabled={busy()}
              onChange={(checked) => void updateSettings({ enabled: checked })}
            />
            {status().enabled ? (
              <SettingsSwitchRow
                ui={ctx.ui}
                title="Read-only mode (session)"
                description="Temporarily block all writes without editing sandbox.json."
                label="Read-only mode"
                checked={status().readOnly}
                disabled={busy()}
                onChange={() => void toggleReadOnly()}
              />
            ) : null}
            {activeSettings().enabled ? (
              <>
                <SettingsSwitchRow
                  ui={ctx.ui}
                  id="user-shell"
                  title="Sandbox user shell"
                  description="Apply sandbox rules to interactive user shell commands as well as AI shell calls."
                  checked={activeSettings().sandboxUserShell}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ sandboxUserShell: checked })}
                />
                <ctx.ui.SettingsRow
                  id="persist"
                  title="Persist Allow always to"
                  description="Target configuration layer updated when you choose Allow always."
                >
                  <ctx.ui.Select
                    label="Persist Allow always to"
                    options={[
                      { value: "session", label: "Session only" },
                      { value: "global", label: "Global (~/.config/opencode/sandbox.json)" },
                    ]}
                    value={activeSettings().persistAlwaysTo}
                    disabled={busy()}
                    onChange={(value: string) => {
                      if (value === "global" || value === "session") {
                        void updateSettings({ persistAlwaysTo: value });
                      }
                    }}
                  />
                </ctx.ui.SettingsRow>
              </>
            ) : null}
            <SettingsSwitchRow
              ui={ctx.ui}
              id="show-bubble"
              title="Show prompt bubble"
              description="Show the Sandbox bubble above the prompt input to quickly toggle sandboxing and view status."
              checked={activeSettings().showBubble}
              disabled={busy()}
              onChange={(checked) => void updateSettings({ showBubble: checked })}
            />
            <SettingsSwitchRow
              ui={ctx.ui}
              id="show-header-button"
              title="Show header toggle button"
              description="Show the Sandbox toggle button in the window header to enable or disable sandboxing."
              checked={activeSettings().showHeaderButton}
              disabled={busy()}
              onChange={(checked) => void updateSettings({ showHeaderButton: checked })}
            />
          </ctx.ui.SettingsSection>
          {activeSettings().enabled ? (
            <>
              <ctx.ui.SettingsSection title="Network Policies">
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="Enable network sandbox"
                  description="Enforce network domain and socket rules (turn off for unrestricted network access)."
                  checked={!activeSettings().networkDisabled}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ networkDisabled: !checked })}
                />
                <PolicyListEditor
                  title="Allowed domains"
                  description="Hostnames and wildcards permitted without prompting."
                  placeholder="e.g. api.github.com or *.npmjs.org"
                  emptyText="No allowed domains configured"
                  items={() => activeSettings().allowedDomains}
                  onSave={(allowedDomains) => updateSettings({ allowedDomains })}
                />
                <PolicyListEditor
                  title="Denied domains"
                  description="Hostnames always blocked without prompting."
                  placeholder="e.g. evil.example"
                  emptyText="No denied domains configured"
                  items={() => activeSettings().deniedDomains}
                  onSave={(deniedDomains) => updateSettings({ deniedDomains })}
                />
                <PolicyListEditor
                  title="Allowed ports"
                  description="Restrict outbound proxy connections to these TCP ports (1-65535). Empty allows all ports."
                  placeholder="e.g. 443 or 3000"
                  emptyText="All ports allowed (no port filter configured)"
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
                  title="Allow local port binding"
                  description="Allow sandboxed processes to bind local TCP/UDP ports."
                  checked={activeSettings().allowLocalBinding}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ allowLocalBinding: checked })}
                />
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="Allow all Unix sockets"
                  description="Allow access to any local Unix domain socket."
                  checked={activeSettings().allowAllUnixSockets}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ allowAllUnixSockets: checked })}
                />
                <PolicyListEditor
                  title="Allowed Unix sockets"
                  description="Specific Unix socket paths permitted inside the sandbox."
                  placeholder="e.g. /var/run/docker.sock"
                  emptyText="No Unix sockets configured"
                  items={() => activeSettings().allowUnixSockets}
                  onSave={(allowUnixSockets) => updateSettings({ allowUnixSockets })}
                />
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="SSH proxy"
                  description="Proxy SSH traffic through the sandbox SOCKS5 proxy."
                  checked={activeSettings().sshProxy}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ sshProxy: checked })}
                />
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="Allow SSH agent socket"
                  description="Forward SSH_AUTH_SOCK into the sandbox."
                  checked={activeSettings().allowSSHAgentSocket}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ allowSSHAgentSocket: checked })}
                />
              </ctx.ui.SettingsSection>
              <ctx.ui.SettingsSection title="Filesystem Policies">
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="Enable filesystem sandbox"
                  description="Enforce OS-level filesystem rules in shell commands (turn off for unrestricted shell filesystem access)."
                  checked={!activeSettings().filesystemDisabled}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ filesystemDisabled: !checked })}
                />
                <PolicyListEditor
                  title="Allowed read paths"
                  description="Directories and globs readable without prompting."
                  placeholder="e.g. ~/.config or /opt/data"
                  emptyText="No allowed read paths configured"
                  items={() => activeSettings().allowRead}
                  onSave={(allowRead) => updateSettings({ allowRead })}
                />
                <PolicyListEditor
                  title="Denied read paths"
                  description="Paths blocked from reading unless overridden by a more specific allowRead."
                  placeholder="e.g. ~/.ssh or /home"
                  emptyText="No denied read paths configured"
                  items={() => activeSettings().denyRead}
                  onSave={(denyRead) => updateSettings({ denyRead })}
                />
                <PolicyListEditor
                  title="Allowed write paths"
                  description="Directories writable without prompting (also grants read access)."
                  placeholder="e.g. . or /tmp"
                  emptyText="No allowed write paths configured"
                  items={() => activeSettings().allowWrite}
                  onSave={(allowWrite) => updateSettings({ allowWrite })}
                />
                <PolicyListEditor
                  title="Denied write paths"
                  description="Paths always blocked from writing (takes precedence over allowWrite)."
                  placeholder="e.g. .env or *.pem"
                  emptyText="No denied write paths configured"
                  items={() => activeSettings().denyWrite}
                  onSave={(denyWrite) => updateSettings({ denyWrite })}
                />
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="Deny mandatory CWD dotfiles"
                  description="Block writes to .gitconfig, .bashrc, .mcp.json, etc. at project root."
                  checked={activeSettings().denyMandatoryCwdFiles}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ denyMandatoryCwdFiles: checked })}
                />
              </ctx.ui.SettingsSection>
            </>
          ) : null}
          <ctx.ui.SettingsSection title="Advanced & Config Files">
            {activeSettings().enabled ? (
              <>
                <PolicyListEditor
                  title="Ignored violations"
                  description="Suppress OS sandbox violation errors for specific commands and paths."
                  placeholder="e.g. git: /tmp/git-lock"
                  emptyText="No ignored violations configured"
                  items={() => activeSettings().ignoreViolations}
                  onSave={(ignoreViolations) => updateSettings({ ignoreViolations })}
                />
                <SettingsSwitchRow
                  ui={ctx.ui}
                  title="Enable sandbox_request_access tool"
                  description="Expose sandbox_status and sandbox_request_access tools to the agent."
                  checked={activeSettings().enableAccessRequestTool}
                  disabled={busy()}
                  onChange={(checked) => void updateSettings({ enableAccessRequestTool: checked })}
                />
              </>
            ) : null}
            <SettingsSwitchRow
              ui={ctx.ui}
              title="Load project sandbox.json"
              description="Global-only setting: load per-project .opencode/sandbox.json overrides."
              checked={activeSettings().loadProjectConfig}
              disabled={busy()}
              onChange={(checked) => void updateSettings({ loadProjectConfig: checked })}
            />
            <ctx.ui.SettingsRow
              title="Global configuration"
              description={status().globalPath || "~/.config/opencode/sandbox.json"}
            >
              {status().globalPath ? (
                <ctx.ui.Button
                  variant="neutral"
                  onClick={() => void openGlobalConfig()}
                >
                  Open global
                </ctx.ui.Button>
              ) : null}
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>
          {status().logExists ? (
            <ctx.ui.SettingsSection title="Activity Log">
              <div style={{ padding: "16px", width: "100%", "box-sizing": "border-box" }}>
                <ActivityLogViewer showRefresh />
              </div>
            </ctx.ui.SettingsSection>
          ) : null}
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
        </ctx.ui.SettingsLayout>
      ),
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
