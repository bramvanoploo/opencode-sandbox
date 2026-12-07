import type { ISandboxManager } from "@bramvanoploo/sandbox-runtime";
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
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  readonly sessionCwds: Map<string, string>;
  readonly pendingToolShellQueue: Array<{ id: string; cwd: string; command: string }>;
  isEnabled(): boolean;
  isInitialized(): boolean;
  isReadOnly(): boolean;
  getConfig(): SandboxConfig;
  getSessionCwd(sessionID?: string): string;
  consumePendingToolShell(cwd: string, command: string): string | undefined;
  emitNotify(variant: NotifyVariant, message: string, title?: string): Promise<void>;
  enableSandbox(setProxyEnvironment: boolean): Promise<{ ok: boolean; message: string }>;
  disableSandbox(): Promise<{ ok: boolean; message: string }>;
  setReadOnly(next?: boolean): Promise<{ readOnly: boolean; message: string }>;
  resetSessionGrants(): Promise<{ cleared: number; message: string }>;
}

const READ_TOOLS = new Set(["read", "glob", "grep", "list"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["shell", "bash", "Bash"]);
const PATCH_TOOLS = new Set(["patch", "apply_patch"]);
// Built-ins the batch tool can run whose side effects the sandbox does not
// police (session state, in-project LSP queries, provider-side search).
// Anything nested in a batch outside these sets is denied or path/domain
// checked — batch calls nested tools without re-firing execute.before.
const BATCH_INERT_TOOLS = new Set([
  "todowrite",
  "question",
  // OpenCode's no-op placeholder part for malformed tool calls.
  "invalid",
  "skill",
  "lsp",
  "websearch",
  "subagent",
  "sandbox_status",
]);

// Tools whose side effects the sandbox polices; anything else passes through.
const POLICY_TOOLS = new Set([
  "cd",
  "webfetch",
  ...READ_TOOLS,
  ...WRITE_TOOLS,
  ...SHELL_TOOLS,
  ...PATCH_TOOLS,
]);

// shortcut: only guards the initial webfetch URL; a redirect from an allowed
// host to a denied one is not re-checked, upgrade when the fetch is interceptable.
function webfetchUrlTarget(
  input: unknown,
): { host: string; port: number } | undefined {
  const raw =
    input && typeof input === "object" ? (input as { url?: unknown }).url : undefined;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "") return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      throw new ToolError({
        message: `Sandbox: webfetch URL "${trimmed}" could not be parsed and was blocked.`,
      });
    }
    try {
      url = new URL(`https://${trimmed}`);
    } catch {
      throw new ToolError({
        message: `Sandbox: webfetch URL "${trimmed}" could not be parsed and was blocked.`,
      });
    }
  }
  if (!url.hostname) {
    throw new ToolError({
      message: `Sandbox: webfetch URL "${trimmed}" could not be parsed and was blocked.`,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ToolError({
      message: `Sandbox: webfetch URL scheme "${url.protocol}" is blocked (only http and https are allowed).`,
    });
  }
  const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { host: url.hostname.replace(/\.+$/, "").toLowerCase(), port };
}

function dropQueuedToolShells(
  queue: Array<{ id: string; cwd: string; command: string }>,
  eventID: string,
): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i]!.id === eventID) queue.splice(i, 1);
  }
}

/** The nested calls of a batch input, or [] when the input is malformed. */
function batchToolCalls(input: unknown): unknown[] {
  const raw =
    input && typeof input === "object"
      ? (input as { tool_calls?: unknown }).tool_calls
      : undefined;
  return Array.isArray(raw) ? raw : [];
}

function extractPathArg(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  if (typeof record.path === "string" && record.path.trim() !== "") return record.path;
  if (typeof record.filePath === "string" && record.filePath.trim() !== "") return record.filePath;
  if (typeof record.file_path === "string" && record.file_path.trim() !== "") {
    return record.file_path;
  }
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
      name: "sandbox-log",
      description: "Show sandbox activity log (optional: allowed | blocked | shell | clear)",
      execute: async ({ sessionID, prompt }) => {
        const arg = commandPromptText(prompt).toLowerCase();
        if (arg === "clear") {
          await rt.permissions.clearAuditLog();
          const msg = "Cleared sandbox activity log.";
          await rt.emitNotify("info", msg, "Sandbox");
          await sendSynthetic(sessionID, msg);
          return;
        }
        const entries = rt.permissions.getAuditLog();
        const filtered =
          arg === "allowed"
            ? entries.filter((e) => e.action === "allowed" || e.action === "once" || e.action === "always")
            : arg === "blocked"
              ? entries.filter((e) => e.action === "denied" || e.action === "rejected")
              : arg === "shell"
                ? entries.filter((e) => e.kind === "shell")
                : entries;
        const lines =
          filtered.length > 0
            ? filtered
                .slice(-30)
                .reverse()
                .map(
                  (e) =>
                    `${new Date(e.timestamp).toLocaleTimeString()} [${e.action}] ${e.kind} ${e.target}${e.detail ? ` (${e.detail})` : ""}`,
                )
            : ["No matching sandbox activity entries."];
        const logPath = rt.permissions.getAuditLogPath();
        const header = logPath ? `Sandbox activity log (${logPath}):` : "Sandbox activity log:";
        await sendSynthetic(sessionID, `${header}\n${lines.join("\n")}`);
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
        const resolvedScope = scope ?? config.persistAlwaysTo ?? "session";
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

/**
 * Apply the sandbox policy for one tool call. Shared by the direct
 * execute.before dispatch and the batch loop (nested calls do not re-fire
 * execute.before), so both paths enforce identical rules. `batched` adapts
 * the cd branch: a batched cd to another directory is rejected because the
 * tracked working directory cannot follow it.
 */
async function enforceToolCall(
  rt: SandboxHooksRuntime,
  config: SandboxConfig,
  toolName: string,
  input: unknown,
  sessionCwd: string,
  meta: ToolCallMeta & { callID: string },
  batched = false,
): Promise<void> {
  if (toolName === "cd") {
    const rawPath = extractPathArg(input);
    if (!rawPath) return;
    const targetCwd = canonicalizePath(rawPath, sessionCwd);
    if (batched) {
      if (targetCwd !== sessionCwd) {
        throw new ToolError({
          message:
            "Sandbox: batched `cd` to another directory is not supported; call `cd` directly so the working directory is tracked.",
        });
      }
      return;
    }
    await rt.permissions.enforceReadPath(targetCwd, config, meta);
    return;
  }

  if (SHELL_TOOLS.has(toolName)) {
    const shellInput = input as { command?: unknown; cwd?: unknown } | undefined;
    const command = typeof shellInput?.command === "string" ? shellInput.command : "";
    const shellCwd =
      typeof shellInput?.cwd === "string" && shellInput.cwd.trim() !== ""
        ? canonicalizePath(shellInput.cwd, sessionCwd)
        : sessionCwd;

    try {
      if (shellCwd !== rt.permissions.defaultCwd) {
        await rt.permissions.enforceReadPath(shellCwd, config, meta);
      }
      await rt.permissions.enforceCommandDomains(command, config, meta);
    } catch (error) {
      await rt.permissions.releaseOnceDomains(meta.callID);
      throw error;
    }

    rt.pendingToolShellQueue.push({ id: meta.callID, cwd: shellCwd, command });
    return;
  }

  if (READ_TOOLS.has(toolName)) {
    const rawPath = extractPathArg(input);
    await rt.permissions.enforceReadPath(
      canonicalizePath(rawPath ?? ".", sessionCwd),
      config,
      meta,
    );
    return;
  }

  if (WRITE_TOOLS.has(toolName)) {
    const rawPath = extractPathArg(input);
    if (!rawPath) return;
    await rt.permissions.enforceWritePath(
      canonicalizePath(rawPath, sessionCwd),
      toolName === "edit",
      config,
      meta,
    );
    return;
  }

  if (toolName === "webfetch") {
    const target = webfetchUrlTarget(input);
    if (target) {
      try {
        await rt.permissions.enforceDomainAccess(target.host, target.port, config, meta);
      } catch (error) {
        await rt.permissions.releaseOnceDomains(meta.callID);
        throw error;
      }
    }
    return;
  }

  if (PATCH_TOOLS.has(toolName)) {
    const patchText =
      input && typeof input === "object"
        ? (input as { patchText?: unknown }).patchText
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
}

export async function registerExecutionHooks(ctx: PluginContext, rt: SandboxHooksRuntime) {
  const activeBatchCalls = new Set<string>();
  const wrappedBatchShells = new Map<string, number>();

  const toolBeforeReg = await ctx.tool.hook("execute.before", async (event) => {
    if (!rt.isEnabled()) return;
    const config = rt.getConfig();

    const sessionCwd = rt.getSessionCwd(event.sessionID);
    const meta: ToolCallMeta & { callID: string } = {
      sessionID: event.sessionID,
      agent: event.agent,
      messageID: event.messageID,
      callID: event.id,
    };
    const toolName = event.tool;

    if (toolName === "batch") {
      // Nested calls bypass execute.before, so re-apply the same policy here.
      const calls = batchToolCalls(event.input);
      activeBatchCalls.add(event.id);
      try {
        for (const call of calls) {
          if (!call || typeof call !== "object") continue;
          const nested = call as { tool?: unknown; parameters?: unknown };
          const name = typeof nested.tool === "string" ? nested.tool : "";
          if (!name || BATCH_INERT_TOOLS.has(name)) continue;
          if (!POLICY_TOOLS.has(name)) {
            throw new ToolError({
              message: `Sandbox: batched tool "${name}" is not recognized and cannot be verified; call it directly instead of inside batch.`,
            });
          }
          await enforceToolCall(rt, config, name, nested.parameters, sessionCwd, meta, true);
        }
      } catch (error) {
        activeBatchCalls.delete(event.id);
        wrappedBatchShells.delete(event.id);
        dropQueuedToolShells(rt.pendingToolShellQueue, event.id);
        await rt.permissions.releaseOnceDomains(event.id);
        throw error;
      }
      return;
    }

    if (POLICY_TOOLS.has(toolName)) {
      await enforceToolCall(rt, config, toolName, event.input, sessionCwd, meta);
    }
  });

  const toolAfterReg = await ctx.tool.hook("execute.after", async (event) => {
    if (event.tool === "cd" && event.status === "completed") {
      const out = event.result?.output as
        | { cwd?: string | null; environment?: string | null }
        | undefined;
      if (out && typeof out === "object") {
        if (
          out.cwd === null ||
          (typeof out.environment === "string" && out.environment !== "local")
        ) {
          rt.sessionCwds.delete(event.sessionID);
        } else if (typeof out.cwd === "string" && out.cwd.trim() !== "") {
          if (rt.sessionCwds.size >= 500 && !rt.sessionCwds.has(event.sessionID)) {
            const oldest = rt.sessionCwds.keys().next().value;
            if (oldest !== undefined) rt.sessionCwds.delete(oldest);
          }
          rt.sessionCwds.set(
            event.sessionID,
            canonicalizePath(out.cwd, rt.permissions.defaultCwd),
          );
        }
      }
    }

    if (SHELL_TOOLS.has(event.tool)) {
      dropQueuedToolShells(rt.pendingToolShellQueue, event.id);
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

    if (event.tool === "batch" || event.tool === "webfetch") {
      // Release "allow once" domain grants and any batched-shell queue markers
      // keyed by this call, mirroring the shell tool path.
      if (event.tool === "batch") {
        dropQueuedToolShells(rt.pendingToolShellQueue, event.id);
        // Nested shells never fire execute.after, but shell.hook wrapped them
        // and each wrap bumps the runtime's cleanup counter; on error/abort
        // release only the nested shells that actually ran wrapShellCommand.
        const wrappedCount = wrappedBatchShells.get(event.id) ?? 0;
        activeBatchCalls.delete(event.id);
        wrappedBatchShells.delete(event.id);
        let cleanupCount = wrappedCount;
        if (event.status === "completed") {
          let nestedShells = 0;
          for (const call of batchToolCalls(event.input)) {
            if (!call || typeof call !== "object") continue;
            const nestedTool = (call as { tool?: unknown }).tool;
            if (typeof nestedTool === "string" && SHELL_TOOLS.has(nestedTool)) nestedShells++;
          }
          cleanupCount = Math.max(wrappedCount, nestedShells);
        }
        if (rt.isInitialized()) {
          for (let i = 0; i < cleanupCount; i++) rt.sandboxManager.cleanupAfterCommand();
        }
      }
      await rt.permissions.releaseOnceDomains(event.id);
    }
  });

  const shellHookReg = await ctx.shell.hook("create.before", async (event) => {
    const toolCallID = rt.consumePendingToolShell(event.cwd, event.command);
    const wasToolShell = toolCallID !== undefined;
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
    const originalCommand = event.command;
    event.command = await wrapShellCommand(
      rt.sandboxManager,
      event.command,
      event.cwd,
      event.shell,
      config.network?.sshProxy !== false,
      rt.platform,
    );
    if (toolCallID && activeBatchCalls.has(toolCallID)) {
      wrappedBatchShells.set(toolCallID, (wrappedBatchShells.get(toolCallID) ?? 0) + 1);
    }
    rt.permissions.recordShellSandboxed(originalCommand);
  });

  return [toolBeforeReg, toolAfterReg, shellHookReg] as const;
}
