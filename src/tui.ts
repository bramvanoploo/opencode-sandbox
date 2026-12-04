import { define as defineTuiPlugin } from "@opencode/plugin/tui/plugin";
import type { ToastVariant } from "@opencode/plugin/tui/context";
import { SandboxRpc } from "./rpc.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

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
              const raw = await rpc.toggle({});
              const res = isRecord(raw) ? raw : {};
              const enabled = res.enabled === true;
              const message = typeof res.message === "string" ? res.message : "Sandbox toggled";
              context.ui.toast.show({
                variant: enabled ? "info" : "warning",
                title: "Sandbox",
                message,
              });
            } catch (error) {
              context.ui.toast.show({
                variant: "error",
                title: "Sandbox",
                message: `Failed to toggle sandbox: ${error instanceof Error ? error.message : String(error)}`,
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
              await context.ui.dialog.alert({
                title: summary,
                message: details,
              });
            } catch (error) {
              context.ui.toast.show({
                variant: "error",
                title: "Sandbox",
                message: `Failed to read sandbox status: ${error instanceof Error ? error.message : String(error)}`,
              });
            }
          },
        },
      ],
      bindings: ["sandbox.toggle"],
    }));

    const unsubscribe = rpc.events.on("notify", (event) => {
      if (context.location?.directory && event.location.directory !== context.location.directory) {
        return;
      }
      const data = isRecord(event.data) ? event.data : {};
      const message = typeof data.message === "string" ? data.message : "";
      if (!message) return;
      context.ui.toast.show({
        variant: asToastVariant(data.variant),
        title: typeof data.title === "string" ? data.title : "Sandbox",
        message,
      });
    });

    return () => {
      unsubscribe();
    };
  },
});
