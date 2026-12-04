import {
  Command,
  ComposerPill,
  Plugin,
  SettingsPage,
  TitlebarItem,
  type IconName,
} from "@opencode/plugin/gui";
import { createEffect, createSignal } from "solid-js";
import {
  extractNotifyPayload,
  formatRpcError,
  isRecord,
  SandboxRpc,
  type AuditEntry,
  type PersistScope,
  type SandboxStatusPayload,
} from "./rpc.js";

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
  settings: {
    enabled: true,
    sandboxUserShell: true,
    persistAlwaysTo: "project",
    allowedDomains: [],
    allowRead: [],
    allowWrite: [],
    denyWrite: [],
  },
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

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseAuditLog(value: unknown): AuditEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((entry) => ({
    timestamp: typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
    kind:
      entry.kind === "read" || entry.kind === "write" || entry.kind === "domain"
        ? entry.kind
        : "read",
    target: typeof entry.target === "string" ? entry.target : "",
    action:
      entry.action === "once" || entry.action === "always" || entry.action === "rejected"
        ? entry.action
        : "denied",
    ...(typeof entry.detail === "string" ? { detail: entry.detail } : {}),
  }));
}

function parseStatusResponse(raw: Record<string, unknown>): SandboxStatusPayload {
  const rawSettings = isRecord(raw.settings) ? raw.settings : {};
  const persistAlwaysTo: PersistScope =
    rawSettings.persistAlwaysTo === "global" || rawSettings.persistAlwaysTo === "session"
      ? rawSettings.persistAlwaysTo
      : "project";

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
    settings: {
      enabled: rawSettings.enabled !== false,
      sandboxUserShell: rawSettings.sandboxUserShell !== false,
      persistAlwaysTo,
      allowedDomains: stringList(rawSettings.allowedDomains),
      allowRead: stringList(rawSettings.allowRead),
      allowWrite: stringList(rawSettings.allowWrite),
      denyWrite: stringList(rawSettings.denyWrite),
    },
  };
}

function formatAuditLines(entries: AuditEntry[]): string {
  if (entries.length === 0) return "No blocked or prompted accesses recorded in this session.";
  return entries
    .slice(-15)
    .map((entry) => {
      const time = new Date(entry.timestamp).toLocaleTimeString();
      return `${time} [${entry.action}] ${entry.kind} ${entry.target}${entry.detail ? ` (${entry.detail})` : ""}`;
    })
    .join("\n");
}

export default Plugin.define({
  setup(ctx) {
    const [status, setStatus] = createSignal<SandboxStatusPayload>(DEFAULT_STATUS);
    const [busy, setBusy] = createSignal(false);
    const [settingsScope, setSettingsScope] = createSignal<"project" | "global">("project");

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

    const refreshStatus = async (notifyOnError = false): Promise<void> => {
      try {
        const raw = await ctx.client.rpc(SandboxRpc).status({});
        if (ctx.signal.aborted || !isRecord(raw)) return;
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
        const raw = await ctx.client.rpc(SandboxRpc).toggle({});
        if (ctx.signal.aborted) return;
        const res = isRecord(raw) ? raw : {};
        setStatus((prev) => ({
          ...prev,
          enabled: res.enabled === true,
          readOnly: res.enabled === true ? prev.readOnly : false,
        }));
      });

    const toggleReadOnly = () =>
      runAction("toggle read-only mode", async () => {
        if (!status().enabled) return;
        const raw = await ctx.client.rpc(SandboxRpc).setReadOnly({});
        if (ctx.signal.aborted) return;
        const res = isRecord(raw) ? raw : {};
        setStatus((prev) => ({ ...prev, readOnly: res.readOnly === true }));
      });

    const resetSessionGrants = () =>
      runAction("clear session grants", async () => {
        await ctx.client.rpc(SandboxRpc).resetSession({});
        if (!ctx.signal.aborted) {
          setStatus((prev) => ({ ...prev, sessionGrantCount: 0 }));
        }
      });

    const updateSettings = (patch: {
      enabled?: boolean;
      sandboxUserShell?: boolean;
      persistAlwaysTo?: PersistScope;
    }) =>
      runAction("save sandbox settings", async () => {
        await ctx.client.rpc(SandboxRpc).updateSettings({
          scope: settingsScope(),
          ...patch,
        });
        await refreshStatus();
      });

    const openStatusDialog = (): void => {
      void refreshStatus(true);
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
            <pre style={preStyle}>
              {status().details || "No sandbox status details available."}
            </pre>
            <div>
              <div style={{ "font-weight": "600", "margin-bottom": "4px" }}>
                Recent Access Log
              </div>
              <pre style={preStyle}>{formatAuditLines(status().auditLog)}</pre>
            </div>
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
      void refreshStatus();
    });

    ctx.add(ComposerPill, {
      id: "sandbox",
      show: (input) => {
        const current = status();
        const session = input.session;
        const projectHref =
          current.projectPath ||
          (session?.directory ? `${session.directory}/.opencode/sandbox.json` : "");
        return {
          icon: current.enabled ? "lock" : "warning",
          tone: current.enabled ? "success" : "warning",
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
              label: "View rules & audit log",
              icon: "info",
              detail: pillDetail(current),
              run: () => openStatusDialog(),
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
                    run: () => ctx.links.open({ href: projectHref, session, exact: true }),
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

    ctx.add(TitlebarItem, () => {
      const current = status();
      return {
        id: "sandbox",
        label: pillLabel(current),
        title:
          current.summary ||
          (current.enabled
            ? "Sandbox active (click to disable)"
            : "Sandbox disabled (click to enable)"),
        icon: "lock" as const,
        busy: busy(),
        pressed: current.enabled,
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
      ],
      render: () => (
        <ctx.ui.SettingsLayout
          title="Sandbox"
          description="OS-level sandboxing and native permission controls for OpenCode."
        >
          <ctx.ui.SettingsSection title="Runtime">
            <ctx.ui.SettingsRow
              title="Save settings changes to"
              description="Target config file updated when toggling settings below."
            >
              <ctx.ui.Select
                label="Save settings changes to"
                options={[
                  { value: "project", label: "Project (.opencode/sandbox.json)" },
                  { value: "global", label: "Global (~/.config/opencode/sandbox.json)" },
                ]}
                value={settingsScope()}
                disabled={busy()}
                onChange={(value: string) => {
                  if (value === "project" || value === "global") setSettingsScope(value);
                }}
              />
            </ctx.ui.SettingsRow>
            <ctx.ui.SettingsRow
              title="Enable sandbox"
              description="Enforce filesystem and network policies for tools and shell commands."
            >
              <ctx.ui.Switch
                label="Enable sandbox"
                checked={status().enabled}
                disabled={busy()}
                onChange={(checked) => void updateSettings({ enabled: checked })}
              />
            </ctx.ui.SettingsRow>
            <ctx.ui.SettingsRow
              title="Read-only mode (session)"
              description="Temporarily block all writes without editing sandbox.json."
            >
              <ctx.ui.Switch
                label="Read-only mode"
                checked={status().readOnly}
                disabled={busy() || !status().enabled}
                onChange={() => void toggleReadOnly()}
              />
            </ctx.ui.SettingsRow>
            <ctx.ui.SettingsRow
              title="Sandbox user shell"
              description="Apply sandbox rules to interactive user shell commands as well as AI shell calls."
            >
              <ctx.ui.Switch
                label="Sandbox user shell"
                checked={status().settings.sandboxUserShell}
                disabled={busy()}
                onChange={(checked) => void updateSettings({ sandboxUserShell: checked })}
              />
            </ctx.ui.SettingsRow>
            <ctx.ui.SettingsRow
              title="Persist Allow always to"
              description="Target configuration layer updated when you choose Allow always."
            >
              <ctx.ui.Select
                label="Persist Allow always to"
                options={[
                  { value: "project", label: "Project (.opencode/sandbox.json)" },
                  { value: "global", label: "Global (~/.config/opencode/sandbox.json)" },
                  { value: "session", label: "Session only" },
                ]}
                value={status().settings.persistAlwaysTo}
                disabled={busy()}
                onChange={(value: string) => {
                  if (value === "project" || value === "global" || value === "session") {
                    void updateSettings({ persistAlwaysTo: value });
                  }
                }}
              />
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>
          <ctx.ui.SettingsSection title="Active Policy">
            <ctx.ui.SettingsRow
              title="Allowed domains"
              description={status().settings.allowedDomains.join(", ") || "(none)"}
            />
            <ctx.ui.SettingsRow
              title="Allowed read paths"
              description={status().settings.allowRead.join(", ") || "(none)"}
            />
            <ctx.ui.SettingsRow
              title="Allowed write paths"
              description={status().settings.allowWrite.join(", ") || "(none)"}
            />
            <ctx.ui.SettingsRow
              title="Denied write paths"
              description={status().settings.denyWrite.join(", ") || "(none)"}
            />
            <ctx.ui.SettingsRow
              title="Configuration files"
              description={`Project: ${status().projectPath || ".opencode/sandbox.json"}`}
            >
              <div style={{ display: "flex", gap: "8px" }}>
                {status().projectPath ? (
                  <ctx.ui.Button
                    variant="neutral"
                    onClick={() => ctx.links.open({ href: status().projectPath, exact: true })}
                  >
                    Open project
                  </ctx.ui.Button>
                ) : null}
                {status().globalPath ? (
                  <ctx.ui.Button
                    variant="neutral"
                    onClick={() => ctx.links.open({ href: status().globalPath, exact: true })}
                  >
                    Open global
                  </ctx.ui.Button>
                ) : null}
              </div>
            </ctx.ui.SettingsRow>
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
      run: () => openStatusDialog(),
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
