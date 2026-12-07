import { define as defineTuiPlugin } from "@opencode/plugin/tui/plugin";
import type { ToastVariant } from "@opencode/plugin/tui/context";
import type { CompanionPluginId, TriadPluginId } from "./companions.js";
import {
  extractNotifyPayload,
  formatRpcError,
  getOutdatedPlugins,
  isRecord,
  SandboxRpc,
} from "./rpc.js";

function asToastVariant(value: unknown): ToastVariant {
  if (value === "info" || value === "success" || value === "warning" || value === "error") {
    return value;
  }
  return "info";
}

export default defineTuiPlugin({
  id: "opencode-sandbox",
  async setup(context) {
    const rpc = context.client.rpc(SandboxRpc);

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "sandbox.toggle",
          title: "Toggle sandbox",
          description: "Toggle OS-level sandbox on or off for this session",
          group: "Sandbox",
          bind: "alt+s",
          palette: true,
          run: async () => {
            try {
              await rpc.toggle({});
            } catch (error) {
              context.ui.toast.show({
                variant: "error",
                title: "Sandbox",
                message: `Failed to toggle sandbox: ${formatRpcError(error)}`,
              });
            }
          },
        },
        {
          id: "sandbox.status",
          title: "Show sandbox status",
          description: "Display current sandbox configuration and active grants",
          group: "Sandbox",
          palette: true,
          run: async () => {
            try {
              const raw = await rpc.status({});
              const res = isRecord(raw) ? raw : {};
              const summary = typeof res.summary === "string" ? res.summary : "Sandbox";
              const details = typeof res.details === "string" ? res.details : "";
              const companions = Array.isArray(res.companions)
                ? (res.companions as Array<Record<string, unknown>>)
                : [];
              const companionLines =
                companions.length > 0
                  ? [
                      "",
                      "Companion Plugins:",
                      ...companions.map((c) => {
                        const state = c.failedError
                          ? `FAILED (${String(c.failedError)})`
                          : c.pendingRestart
                            ? "installed (restart OpenCode)"
                            : c.installed
                              ? "installed"
                              : "NOT INSTALLED — strongly recommended";
                        return `- ${String(c.title)}: ${state}`;
                      }),
                    ]
                  : [];
              await context.ui.dialog.alert({
                title: summary,
                message: [details, ...companionLines].filter(Boolean).join("\n"),
              });
            } catch (error) {
              context.ui.toast.show({
                variant: "error",
                title: "Sandbox",
                message: `Failed to read sandbox status: ${formatRpcError(error)}`,
              });
            }
          },
        },
        {
          id: "sandbox.install-companions",
          title: "Install companion sandbox plugins",
          description: "Strongly recommended: install opencode-mcp-sandbox and opencode-leak-guard",
          group: "Sandbox",
          palette: true,
          run: async () => {
            try {
              const raw = await rpc.status({});
              const res = isRecord(raw) ? raw : {};
              const companions = Array.isArray(res.companions)
                ? (res.companions as Array<{ id: string; title: string; packageName: string; recommendation: string; installed: boolean }>)
                : [];
              const missing = companions.filter((c) => !c.installed);
              if (missing.length === 0) {
                context.ui.toast.show({
                  variant: "success",
                  title: "Sandbox",
                  message: "All companion plugins are already installed.",
                });
                return;
              }
              const choice = await context.ui.dialog.select<string>({
                title: "Install Companion Plugins",
                placeholder: "Choose a companion plugin to install",
                options: [
                  ...(missing.length > 1
                    ? [
                        {
                          title: "Install both (opencode-mcp-sandbox + opencode-leak-guard)",
                          value: "all",
                          description:
                            "Strongly recommended: adds MCP sandboxing and egress/secret leak protection.",
                        },
                      ]
                    : []),
                  ...missing.map((c) => ({
                    title: `Install ${c.title} (${c.packageName})`,
                    value: c.id,
                    description: c.recommendation,
                  })),
                ],
              });
              if (!choice) return;
              await rpc.installCompanion({
                id: choice as CompanionPluginId | "all",
              });
            } catch (error) {
              context.ui.toast.show({
                variant: "error",
                title: "Sandbox",
                message: `Failed to install companion plugin: ${formatRpcError(error)}`,
              });
            }
          },
        },
        {
          id: "sandbox.update-plugins",
          title: "Sandbox: Check & update security plugins",
          description: "Check npm for updates and update opencode-sandbox and companion plugins",
          group: "Sandbox",
          palette: true,
          run: async () => {
            const showUpToDateToast = () =>
              context.ui.toast.show({
                variant: "info",
                title: "Sandbox",
                message: "All installed security plugins are up to date.",
              });
            try {
              const check = (await rpc.checkUpdates({})) as { ok?: boolean; updatesAvailable?: number };
              if (check.updatesAvailable === 0) {
                showUpToDateToast();
                return;
              }
              const status = (await rpc.status({})) as {
                selfUpdate?: { id: string; title: string; installedVersion?: string; latestVersion?: string; updateAvailable: boolean; packageName: string };
                companions?: Array<{ id: string; title: string; installedVersion?: string; latestVersion?: string; updateAvailable?: boolean; packageName: string }>;
              };
              const candidates = getOutdatedPlugins(status);
              if (candidates.length === 0) {
                showUpToDateToast();
                return;
              }
              const choice = await context.ui.dialog.select<string>({
                title: "Update Security Plugins",
                placeholder: "Choose a plugin to update",
                options: [
                  ...(candidates.length > 1
                    ? [
                        {
                          title: `Update all (${candidates.length} outdated)`,
                          value: "all",
                          description: candidates.map((c) => `${c.title} -> v${c.latestVersion}`).join(", "),
                        },
                      ]
                    : []),
                  ...candidates.map((c) => ({
                    title: `Update ${c.title} (${c.installedVersion ?? "?"} -> v${c.latestVersion})`,
                    value: c.id,
                    description: c.packageName,
                  })),
                ],
              });
              if (!choice) return;
              await rpc.updatePlugin({ id: choice as TriadPluginId | "all" });
            } catch (error) {
              context.ui.toast.show({
                variant: "error",
                title: "Sandbox",
                message: `Failed to update plugin: ${formatRpcError(error)}`,
              });
            }
          },
        },
      ],
      bindings: ["sandbox.toggle"],
    }));

    const unsubscribe = rpc.events.on("notify", (event) => {
      const payload = extractNotifyPayload(event, context.location?.directory);
      if (!payload) return;
      context.ui.toast.show({
        variant: asToastVariant(payload.variant),
        title: payload.title,
        message: payload.message,
      });
    });

    return () => {
      unsubscribe();
    };
  },
});
