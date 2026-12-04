import type { ISandboxManager } from "@carderne/sandbox-runtime";
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";

import { getConfigPaths, type PersistScope, type SandboxConfig } from "./config.js";
import { formatSandboxConfiguration, formatSandboxStatus } from "./format.js";
import { PermissionCoordinator, type PermissionKind, type ToolCallMeta } from "./permissions.js";
import { canonicalizePath, extractPatchTargets } from "./policy.js";
import { supportsNodeEnvProxy, wrapShellCommand } from "./sandbox-runtime.js";

export type NotifyVariant = "info" | "success" | "warning" | "error";

export interface SandboxHooksRuntime {
  readonly permissions: PermissionCoordinator;
  readonly sandboxManager: ISandboxManager;
  readonly nodeVersion: string;
  readonly sessionCwds: Map<string, string>;
  readonly pendingToolShellQueue: Array<{ id: string; cwd: string; command: string }>;
  isEnabled(): boolean;
  isInitialized(): boolean;
  isReadOnly(): boolean;
  getConfig(): SandboxConfig;
  getSessionCwd(sessionID?: string): string;
  consumePendingToolShell(cwd: string, command: string): boolean;
  emitNotify(variant: NotifyVariant, message: string, title?: string): Promise<void>;
  enableSandbox(setProxyEnvironment: boolean): Promise<{ ok: boolean; message: string }>;
  disableSandbox(): Promise<{ ok: boolean; message: string }>;
  setReadOnly(next?: boolean): Promise<{ readOnly: boolean; message: string }>;
  resetSessionGrants(): Promise<{ cleared: number; message: string }>;
}

const READ_TOOLS = new Set(["read", "glob", "grep", "list"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["shell", "bash", "Bash"]);

function extractPathArg(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  if (typeof record.path === "string" && record.path.trim() !== "") return record.path;
  if (typeof record.filePath === "string" && record.filePath.trim() !== "") return record.filePath;
  return undefined;
}

function commandPromptText(prompt: { text?: string }): string {
  return typeof prompt.text === "string" ? prompt.text.trim() : "";
}

export function registerAccessTools(ctx: PluginContext, rt: SandboxHooksRuntime) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "sandbox_status",
      description:
        "Inspect sandbox enabled state, effective allow and deny rules, and session-only grants. " +
        "Relative filesystem rules are resolved against cwd. Write access also grants read access. " +
        "denyWrite and deniedDomains override allows; for reads, the more specific of allowRead and denyRead wins.",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      options: { codemode: true },
      execute: async (_input, toolCtx) => {
        const status = rt.permissions.getStatusSnapshot(toolCtx.sessionID);
        return {
          content: JSON.stringify(status, null, 2),
          metadata: status,
        };
      },
    });

    editor.add({
      name: "sandbox_request_access",
      description:
        "Request user approval for read or write access to a path, or network access to a domain. " +
        "Use sandbox_status to inspect current permissions. Already-allowed access does not prompt.",
      input: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["read", "write", "domain"] },
          target: {
            type: "string",
            minLength: 1,
            description: "Filesystem path or domain hostname",
          },
          reason: {
            type: "string",
            minLength: 1,
            description: "Why this access is needed",
          },
        },
        required: ["kind", "target", "reason"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (rawInput, toolCtx) => {
        const { kind, target, reason } = rawInput as {
          kind: PermissionKind;
          target: string;
          reason: string;
        };
        return rt.permissions.requestAccess({
          kind,
          target,
          reason,
          signal: toolCtx.signal,
          meta: {
            sessionID: toolCtx.sessionID,
            agent: toolCtx.agent,
            messageID: toolCtx.messageID,
            callID: toolCtx.id,
          },
        });
      },
    });
  });
}

export function registerCommands(ctx: PluginContext, rt: SandboxHooksRuntime) {
  return ctx.command.transform((editor) => {
    const sendSynthetic = async (sessionID: string, text: string) => {
      try {
        await ctx.session.synthetic({
          sessionID: sessionID as never,
          text,
          description: "opencode-sandbox command output",
          resume: false,
        });
      } catch {
        // Ignore when invoked without an active session.
      }
    };

    editor.add({
      name: "sandbox",
      description: "Show sandbox configuration",
      execute: async ({ sessionID }) => {
        const config = rt.getConfig();
        const details = formatSandboxConfiguration(
          config,
          getConfigPaths(rt.permissions.defaultCwd),
          rt.permissions.allowances,
          rt.isEnabled(),
        );
        const audit = rt.permissions.getAuditLog();
        const auditLines =
          audit.length > 0
            ? [
                "",
                "Recent accesses:",
                ...audit.slice(-10).map(
                  (e) => `  [${e.action}] ${e.kind} ${e.target}${e.detail ? ` (${e.detail})` : ""}`,
                ),
              ]
            : [];
        await rt.emitNotify(
          "info",
          formatSandboxStatus(config, rt.isEnabled()),
          "Sandbox",
        );
        await sendSynthetic(sessionID, `${details}${auditLines.join("\n")}`);
      },
    });

    editor.add({
      name: "sandbox-enable",
      description: "Enable the sandbox for this session",
      execute: async ({ sessionID }) => {
        const res = await rt.enableSandbox(false);
        await rt.emitNotify(res.ok ? "info" : "warning", res.message, "Sandbox");
        await sendSynthetic(sessionID, res.message);
      },
    });

    editor.add({
      name: "sandbox-disable",
      description: "Disable the sandbox for this session",
      execute: async ({ sessionID }) => {
        const res = await rt.disableSandbox();
        await rt.emitNotify("info", res.message, "Sandbox");
        await sendSynthetic(sessionID, res.message);
      },
    });

    editor.add({
      name: "sandbox-readonly",
      description: "Toggle temporary read-only mode (blocks all writes for this session)",
      execute: async ({ sessionID }) => {
        const res = await rt.setReadOnly();
        await rt.emitNotify("info", res.message, "Sandbox");
        await sendSynthetic(sessionID, res.message);
      },
    });

    editor.add({
      name: "sandbox-reset",
      description: "Clear all temporary session-only sandbox allowances",
      execute: async ({ sessionID }) => {
        const res = await rt.resetSessionGrants();
        await rt.emitNotify("info", res.message, "Sandbox");
        await sendSynthetic(sessionID, res.message);
      },
    });

    editor.add({
      name: "sandbox-allow",
      description:
        "Allow a domain or read/write path: /sandbox-allow <domain|read|write> <target> [session|project|global]",
      execute: async ({ sessionID, prompt }) => {
        const args = commandPromptText(prompt);
        const tokens = args ? args.split(/\s+/) : [];
        const kind = tokens[0];
        const last = tokens.at(-1);
        const hasExplicitScope =
          tokens.length >= 3 && (last === "session" || last === "project" || last === "global");
        const scope: PersistScope | undefined = hasExplicitScope
          ? (last as PersistScope)
          : undefined;
        const targetArg = (hasExplicitScope ? tokens.slice(1, -1) : tokens.slice(1)).join(" ");

        if ((kind !== "domain" && kind !== "read" && kind !== "write") || !targetArg) {
          const usage =
            "Usage: /sandbox-allow <domain|read|write> <domain-or-path> [session|project|global]";
          await rt.emitNotify("error", usage, "Sandbox");
          await sendSynthetic(sessionID, usage);
          return;
        }

        const config = rt.getConfig();
        const sessionCwd = rt.getSessionCwd(sessionID);
        const target = kind === "domain" ? targetArg : canonicalizePath(targetArg, sessionCwd);
        const resolvedScope = scope ?? config.persistAlwaysTo ?? "project";
        const grant = await rt.permissions.grantAllowance(kind, target, resolvedScope, config);
        if (!grant.persisted && grant.error) {
          const msg = `Added ${target} to ${grant.configKey} for this session, but failed to save to ${resolvedScope} config: ${grant.error}`;
          await rt.emitNotify("warning", msg, "Sandbox");
          await sendSynthetic(sessionID, msg);
          return;
        }
        const msg = `Added ${target} to ${grant.configKey} (${resolvedScope})`;
        await rt.emitNotify("info", msg, "Sandbox");
        await sendSynthetic(sessionID, msg);
      },
    });
  });
}

export async function registerExecutionHooks(ctx: PluginContext, rt: SandboxHooksRuntime) {
  const toolBeforeReg = await ctx.tool.hook("execute.before", async (event) => {
    if (!rt.isEnabled()) return;
    const config = rt.getConfig();

    const sessionCwd = rt.getSessionCwd(event.sessionID);
    const meta: ToolCallMeta = {
      sessionID: event.sessionID,
      agent: event.agent,
      messageID: event.messageID,
      callID: event.id,
    };
    const toolName = event.tool;

    if (toolName === "cd") {
      const rawPath = extractPathArg(event.input);
      if (!rawPath) return;
      await rt.permissions.enforceReadPath(canonicalizePath(rawPath, sessionCwd), config, meta);
      return;
    }

    if (SHELL_TOOLS.has(toolName)) {
      const input = event.input as { command?: unknown; cwd?: unknown } | undefined;
      const command = typeof input?.command === "string" ? input.command : "";
      const shellCwd =
        typeof input?.cwd === "string" && input.cwd.trim() !== ""
          ? canonicalizePath(input.cwd, sessionCwd)
          : sessionCwd;

      try {
        if (shellCwd !== rt.permissions.defaultCwd) {
          await rt.permissions.enforceReadPath(shellCwd, config, meta);
        }
        await rt.permissions.enforceCommandDomains(command, config, meta);
      } catch (error) {
        await rt.permissions.releaseOnceDomains(event.id);
        throw error;
      }

      rt.pendingToolShellQueue.push({ id: event.id, cwd: shellCwd, command });
      return;
    }

    if (READ_TOOLS.has(toolName)) {
      const rawPath = extractPathArg(event.input);
      await rt.permissions.enforceReadPath(
        canonicalizePath(rawPath ?? ".", sessionCwd),
        config,
        meta,
      );
      return;
    }

    if (WRITE_TOOLS.has(toolName)) {
      const rawPath = extractPathArg(event.input);
      if (!rawPath) return;
      await rt.permissions.enforceWritePath(
        canonicalizePath(rawPath, sessionCwd),
        toolName === "edit",
        config,
        meta,
      );
      return;
    }

    if (toolName === "patch" || toolName === "apply_patch") {
      const patchText =
        event.input && typeof event.input === "object"
          ? (event.input as { patchText?: unknown }).patchText
          : undefined;
      if (typeof patchText !== "string") return;

      for (const target of extractPatchTargets(patchText)) {
        await rt.permissions.enforceWritePath(
          canonicalizePath(target.path, sessionCwd),
          target.needsRead,
          config,
          meta,
        );
      }
    }
  });

  const toolAfterReg = await ctx.tool.hook("execute.after", async (event) => {
    if (event.tool === "cd" && event.status === "completed") {
      const out = event.result.output as
        | { cwd?: string | null; environment?: string | null }
        | undefined;
      if (out && typeof out === "object") {
        if (
          out.cwd === null ||
          (typeof out.environment === "string" && out.environment !== "local")
        ) {
          rt.sessionCwds.delete(event.sessionID);
        } else if (typeof out.cwd === "string" && out.cwd.trim() !== "") {
          rt.sessionCwds.set(
            event.sessionID,
            canonicalizePath(out.cwd, rt.permissions.defaultCwd),
          );
        }
      }
    }

    if (SHELL_TOOLS.has(event.tool)) {
      for (let i = rt.pendingToolShellQueue.length - 1; i >= 0; i--) {
        if (rt.pendingToolShellQueue[i]!.id === event.id) {
          rt.pendingToolShellQueue.splice(i, 1);
        }
      }
      await rt.permissions.releaseOnceDomains(event.id);
      if (rt.isInitialized()) {
        rt.sandboxManager.cleanupAfterCommand();
      }
      if (rt.isEnabled() && event.status === "error") {
        const errMsg =
          event.error instanceof Error ? event.error.message : String(event.error ?? "");
        if (errMsg.includes("Operation not permitted")) {
          event.error = new ToolError({
            message: `Error: Command failed with OS-level sandbox restriction: ${errMsg}`,
            error: event.error,
          });
        }
      }
    }
  });

  const shellHookReg = await ctx.shell.hook("create.before", async (event) => {
    const wasToolShell = rt.consumePendingToolShell(event.cwd, event.command);
    if (!rt.isEnabled() || !rt.isInitialized()) return;
    const config = rt.getConfig();

    if (config.sandboxUserShell === false && !wasToolShell) {
      return;
    }

    if (!wasToolShell && !config.network?.disabled && event.command) {
      rt.permissions.enforceDeniedDomains(event.command, config);
    }

    if (supportsNodeEnvProxy(rt.nodeVersion)) {
      event.env.NODE_USE_ENV_PROXY ??= "1";
    }
    event.command = await wrapShellCommand(
      rt.sandboxManager,
      event.command,
      event.cwd,
      event.shell,
      config.network?.sshProxy !== false,
    );
  });

  return [toolBeforeReg, toolAfterReg, shellHookReg] as const;
}
