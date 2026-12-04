import { Rpc } from "@opencode/plugin/rpc";

export const SandboxRpc = Rpc.define({
  id: "sandbox",
  methods: {
    status: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          initialized: { type: "boolean" },
          summary: { type: "string" },
          details: { type: "string" },
        },
        required: ["enabled", "initialized", "summary", "details"],
        additionalProperties: false,
      },
    },
    toggle: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["enabled", "message"],
        additionalProperties: false,
      },
    },
  },
  events: {
    notify: {
      schema: {
        type: "object",
        properties: {
          variant: { type: "string", enum: ["info", "success", "warning", "error"] },
          title: { type: "string" },
          message: { type: "string" },
        },
        required: ["variant", "message"],
        additionalProperties: false,
      },
    },
  },
});
