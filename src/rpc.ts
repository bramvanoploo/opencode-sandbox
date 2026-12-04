import { Rpc } from "@opencode/plugin/rpc";
import type { PersistScope } from "./config.js";
import type { AuditEntry } from "./permissions.js";

export type { AuditEntry, PersistScope };

export interface SandboxSettingsSnapshot {
  enabled: boolean;
  sandboxUserShell: boolean;
  persistAlwaysTo: PersistScope;
  allowedDomains: string[];
  allowRead: string[];
  allowWrite: string[];
  denyWrite: string[];
}

export interface SandboxStatusPayload {
  enabled: boolean;
  initialized: boolean;
  readOnly: boolean;
  sessionGrantCount: number;
  projectPath: string;
  globalPath: string;
  projectConfigExists: boolean;
  globalConfigExists: boolean;
  summary: string;
  details: string;
  auditLog: AuditEntry[];
  settings: SandboxSettingsSnapshot;
}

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
          readOnly: { type: "boolean" },
          sessionGrantCount: { type: "number" },
          projectPath: { type: "string" },
          globalPath: { type: "string" },
          projectConfigExists: { type: "boolean" },
          globalConfigExists: { type: "boolean" },
          summary: { type: "string" },
          details: { type: "string" },
          auditLog: {
            type: "array",
            items: {
              type: "object",
              properties: {
                timestamp: { type: "number" },
                kind: { type: "string" },
                target: { type: "string" },
                action: { type: "string" },
                detail: { type: "string" },
              },
              required: ["timestamp", "kind", "target", "action"],
              additionalProperties: false,
            },
          },
          settings: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              sandboxUserShell: { type: "boolean" },
              persistAlwaysTo: { type: "string", enum: ["project", "global", "session"] },
              allowedDomains: { type: "array", items: { type: "string" } },
              allowRead: { type: "array", items: { type: "string" } },
              allowWrite: { type: "array", items: { type: "string" } },
              denyWrite: { type: "array", items: { type: "string" } },
            },
            required: [
              "enabled",
              "sandboxUserShell",
              "persistAlwaysTo",
              "allowedDomains",
              "allowRead",
              "allowWrite",
              "denyWrite",
            ],
            additionalProperties: false,
          },
        },
        required: [
          "enabled",
          "initialized",
          "readOnly",
          "sessionGrantCount",
          "projectPath",
          "globalPath",
          "projectConfigExists",
          "globalConfigExists",
          "summary",
          "details",
          "auditLog",
          "settings",
        ],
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
    setReadOnly: {
      input: {
        type: "object",
        properties: { readOnly: { type: "boolean" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          readOnly: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["readOnly", "message"],
        additionalProperties: false,
      },
    },
    resetSession: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          cleared: { type: "number" },
          message: { type: "string" },
        },
        required: ["cleared", "message"],
        additionalProperties: false,
      },
    },
    updateSettings: {
      input: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["project", "global"] },
          enabled: { type: "boolean" },
          sandboxUserShell: { type: "boolean" },
          persistAlwaysTo: { type: "string", enum: ["project", "global", "session"] },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["ok", "message"],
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function formatRpcError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface NotifyPayload {
  variant: unknown;
  title: string;
  message: string;
}

export function extractNotifyPayload(
  event: { location?: { directory?: string }; data?: unknown },
  currentDirectory?: string,
): NotifyPayload | undefined {
  const eventDir = event.location?.directory;
  if (
    typeof eventDir === "string" &&
    typeof currentDirectory === "string" &&
    eventDir !== currentDirectory
  ) {
    return undefined;
  }
  const data = isRecord(event.data) ? event.data : {};
  const message = typeof data.message === "string" ? data.message : "";
  if (!message) return undefined;
  return {
    variant: data.variant,
    title: typeof data.title === "string" && data.title ? data.title : "Sandbox",
    message,
  };
}
