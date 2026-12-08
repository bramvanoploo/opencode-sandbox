import { Rpc } from "@opencode/plugin/rpc";
import type { PersistScope } from "./config.js";
import type { AuditEntry } from "./audit-log.js";
import type { CompanionPluginStatus, PluginUpdateInfo, TriadPluginId } from "./companions.js";

export type { AuditEntry, CompanionPluginStatus, PersistScope, PluginUpdateInfo, TriadPluginId };

export const TRIAD_PLUGIN_IDS: readonly TriadPluginId[] = [
  "opencode-sandbox",
  "opencode-mcp-sandbox",
  "opencode-leak-guard",
];

export interface OutdatedPluginItem {
  id: string;
  title: string;
  packageName: string;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
}

export function getOutdatedPlugins(status: {
  selfUpdate?: OutdatedPluginItem;
  companions?: ReadonlyArray<OutdatedPluginItem>;
}): OutdatedPluginItem[] {
  return [
    ...(status.selfUpdate?.updateAvailable ? [status.selfUpdate] : []),
    ...(status.companions ?? []).filter((c) => c.updateAvailable),
  ];
}

export interface SandboxSettingsSnapshot {
  enabled: boolean;
  sandboxUserShell: boolean;
  enableAccessRequestTool: boolean;
  showBubble: boolean;
  showHeaderButton: boolean;
  loadProjectConfig: boolean;
  persistAlwaysTo: PersistScope;
  networkDisabled: boolean;
  allowLocalBinding: boolean;
  allowAllUnixSockets: boolean;
  allowSSHAgentSocket: boolean;
  sshProxy: boolean;
  filesystemDisabled: boolean;
  denyMandatoryCwdFiles: boolean;
  allowedDomains: string[];
  deniedDomains: string[];
  allowedPorts: number[];
  allowUnixSockets: string[];
  allowRead: string[];
  denyRead: string[];
  allowWrite: string[];
  denyWrite: string[];
  ignoreViolations: string[];
}

export interface ProjectRulesPayload {
  allowedDomains: string[];
  deniedDomains: string[];
  allowedPorts: number[];
  allowRead: string[];
  denyRead: string[];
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
  logPath?: string;
  logExists?: boolean;
  settings: SandboxSettingsSnapshot;
  globalSettings: SandboxSettingsSnapshot;
  projectOverrideKeys?: string[];
  projectRules?: ProjectRulesPayload;
  companions?: Array<
    CompanionPluginStatus & {
      installedVersion?: string;
      latestVersion?: string;
      updateAvailable?: boolean;
    }
  >;
  selfUpdate?: PluginUpdateInfo;
}

export const DEFAULT_SETTINGS_SNAPSHOT: SandboxSettingsSnapshot = {
  enabled: true,
  sandboxUserShell: true,
  enableAccessRequestTool: false,
  showBubble: true,
  showHeaderButton: true,
  loadProjectConfig: true,
  persistAlwaysTo: "session",
  networkDisabled: false,
  allowLocalBinding: false,
  allowAllUnixSockets: false,
  allowSSHAgentSocket: false,
  sshProxy: true,
  filesystemDisabled: false,
  denyMandatoryCwdFiles: true,
  allowedDomains: [],
  deniedDomains: [],
  allowedPorts: [],
  allowUnixSockets: [],
  allowRead: [],
  denyRead: [],
  allowWrite: [],
  denyWrite: [],
  ignoreViolations: [],
};

const SETTINGS_SNAPSHOT_PROPERTIES = {
  enabled: { type: "boolean" },
  sandboxUserShell: { type: "boolean" },
  enableAccessRequestTool: { type: "boolean" },
  showBubble: { type: "boolean" },
  showHeaderButton: { type: "boolean" },
  loadProjectConfig: { type: "boolean" },
  persistAlwaysTo: { type: "string", enum: ["project", "global", "session"] },
  networkDisabled: { type: "boolean" },
  allowLocalBinding: { type: "boolean" },
  allowAllUnixSockets: { type: "boolean" },
  allowSSHAgentSocket: { type: "boolean" },
  sshProxy: { type: "boolean" },
  filesystemDisabled: { type: "boolean" },
  denyMandatoryCwdFiles: { type: "boolean" },
  allowedDomains: { type: "array", items: { type: "string" } },
  deniedDomains: { type: "array", items: { type: "string" } },
  allowedPorts: { type: "array", items: { type: "number" } },
  allowUnixSockets: { type: "array", items: { type: "string" } },
  allowRead: { type: "array", items: { type: "string" } },
  denyRead: { type: "array", items: { type: "string" } },
  allowWrite: { type: "array", items: { type: "string" } },
  denyWrite: { type: "array", items: { type: "string" } },
  ignoreViolations: { type: "array", items: { type: "string" } },
} as const;

const SETTINGS_SNAPSHOT_SCHEMA = {
  type: "object",
  properties: SETTINGS_SNAPSHOT_PROPERTIES,
  required: Object.keys(SETTINGS_SNAPSHOT_PROPERTIES) as Array<
    keyof typeof SETTINGS_SNAPSHOT_PROPERTIES
  >,
  additionalProperties: false,
} as const;

const COMPANION_STATUS_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", enum: ["opencode-mcp-sandbox", "opencode-leak-guard"] },
    packageName: { type: "string" },
    title: { type: "string" },
    summary: { type: "string" },
    recommendation: { type: "string" },
    repoUrl: { type: "string" },
    npmUrl: { type: "string" },
    installed: { type: "boolean" },
    active: { type: "boolean" },
    pendingRestart: { type: "boolean" },
    failedError: { type: "string" },
    installedVersion: { type: "string" },
    latestVersion: { type: "string" },
    updateAvailable: { type: "boolean" },
  },
  required: [
    "id",
    "packageName",
    "title",
    "summary",
    "recommendation",
    "repoUrl",
    "npmUrl",
    "installed",
    "active",
    "pendingRestart",
  ],
  additionalProperties: false,
} as const;

const PLUGIN_UPDATE_INFO_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", enum: TRIAD_PLUGIN_IDS },
    packageName: { type: "string" },
    title: { type: "string" },
    installedVersion: { type: "string" },
    latestVersion: { type: "string" },
    updateAvailable: { type: "boolean" },
    checkedAt: { type: "number" },
  },
  required: ["id", "packageName", "title", "updateAvailable"],
  additionalProperties: false,
} as const;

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
          logPath: { type: "string" },
          logExists: { type: "boolean" },
          settings: SETTINGS_SNAPSHOT_SCHEMA,
          globalSettings: SETTINGS_SNAPSHOT_SCHEMA,
          projectOverrideKeys: { type: "array", items: { type: "string" } },
          projectRules: {
            type: "object",
            properties: {
              allowedDomains: { type: "array", items: { type: "string" } },
              deniedDomains: { type: "array", items: { type: "string" } },
              allowedPorts: { type: "array", items: { type: "number" } },
              allowRead: { type: "array", items: { type: "string" } },
              denyRead: { type: "array", items: { type: "string" } },
              allowWrite: { type: "array", items: { type: "string" } },
              denyWrite: { type: "array", items: { type: "string" } },
            },
            additionalProperties: false,
          },
          companions: { type: "array", items: COMPANION_STATUS_SCHEMA },
          selfUpdate: PLUGIN_UPDATE_INFO_SCHEMA,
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
          "globalSettings",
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
    clearLog: {
      input: { type: "object", additionalProperties: false },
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
    updateSettings: {
      input: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["project", "global"] },
          resetAll: { type: "boolean" },
          resetKeys: { type: "array", items: { type: "string" } },
          ...SETTINGS_SNAPSHOT_SCHEMA.properties,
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
    createProjectConfig: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          path: { type: "string" },
          created: { type: "boolean" },
          failed: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["path", "created", "failed", "message"],
        additionalProperties: false,
      },
    },
    installCompanion: {
      input: {
        type: "object",
        properties: {
          id: { type: "string", enum: ["opencode-mcp-sandbox", "opencode-leak-guard", "all"] },
        },
        required: ["id"],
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
    checkUpdates: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          updatesAvailable: { type: "number" },
        },
        required: ["ok", "updatesAvailable"],
        additionalProperties: false,
      },
    },
    updatePlugin: {
      input: {
        type: "object",
        properties: {
          id: {
            type: "string",
            enum: [...TRIAD_PLUGIN_IDS, "all"],
          },
        },
        required: ["id"],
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

// Fail-closed: return undefined if any element is invalid so malformed arrays
// are ignored as a layer and rejected by updateSettings instead of becoming [].
export function parseAllowedPorts(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ports: number[] = [];
  for (const item of value) {
    const num =
      typeof item === "number"
        ? item
        : typeof item === "string" && item.trim()
          ? Number(item)
          : NaN;
    if (!Number.isInteger(num) || num < 1 || num > 65535) return undefined;
    if (!ports.includes(num)) ports.push(num);
  }
  return ports;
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
