import { define as defineTuiPlugin } from "@opencode/plugin/tui/plugin";
import type { ToastVariant } from "@opencode/plugin/tui/context";
import { extractNotifyPayload, formatRpcError, isRecord, SandboxRpc } from "./rpc.js";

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
              await context.ui.dialog.alert({
                title: summary,
                message: details,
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
