import { existsSync } from "node:fs";
import { createSandboxManager, type ISandboxManager } from "@carderne/sandbox-runtime";
import { Plugin } from "@opencode/plugin";
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";

import { getConfigPaths, loadConfig, updateConfigSettings, type PersistScope, type SandboxConfig } from "./config.js";
import {
  formatSandboxConfiguration,
  formatSandboxStatus,
  getAllDomainsWarning,
  getLinuxUnenforcedGlobsWarning,
} from "./format.js";
import {
  registerAccessTools,
  registerCommands,
  registerExecutionHooks,
  type NotifyVariant,
  type SandboxHooksRuntime,
} from "./hooks.js";
import { PermissionCoordinator } from "./permissions.js";
import { canonicalizePath } from "./policy.js";
import { isRecord, SandboxRpc } from "./rpc.js";
import {
  clearSessionAllowances,
  initializeSandbox,
  type SessionAllowances,
  supportsNodeEnvProxy,
  supportsSandboxPlatform,
  updateSandboxConfig,
} from "./sandbox-runtime.js";

export interface SandboxPluginDeps {
  createManager?: () => ISandboxManager;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
}

function isEnvNoSandbox(): boolean {
  const val = process.env.OPENCODE_NO_SANDBOX?.trim().toLowerCase();
  return val === "1" || val === "true" || val === "yes";
}

async function resetSandboxManager(
  manager: ISandboxManager,
  initialized: boolean,
): Promise<void> {
  if (!initialized) return;
  try {
    await manager.reset();
  } catch {
    // Ignore cleanup errors.
  }
}

export function createSandboxPlugin(deps: SandboxPluginDeps = {}) {
  return Plugin.define({
    id: "opencode-sandbox",
    async setup(ctx: PluginContext) {
      const sandboxManager = (deps.createManager ?? createSandboxManager)();
      const platform = deps.platform ?? process.platform;
      const nodeVersion = deps.nodeVersion ?? process.versions.node;
      const defaultCwd = canonicalizePath(ctx.location.directory);
      const pluginOptions = ctx.options;

      let sandboxEnabled = false;
      let sandboxInitialized = false;
      let readOnlyMode = false;
      let lifecycleEpoch = 0;
      let enableInFlight: Promise<{ ok: boolean; message: string }> | undefined;
      const allowances: SessionAllowances = { domains: [], readPaths: [], writePaths: [] };
      const pendingToolShellQueue: Array<{ id: string; cwd: string; command: string }> = [];
      const sessionCwds = new Map<string, string>();
      let rpcRegistration: RpcRegistration<typeof SandboxRpc> | undefined;

      const getConfig = (): SandboxConfig => loadConfig(defaultCwd, pluginOptions);
      const getSessionCwd = (sessionID?: string): string =>
        (sessionID ? sessionCwds.get(sessionID) : undefined) ?? defaultCwd;

      const refreshSandbox = (config = getConfig()): void => {
        if (!sandboxInitialized) return;
        try {
          updateSandboxConfig(sandboxManager, {
            config,
            allowances,
            platform,
            baseCwd: defaultCwd,
            extraDomains: permissions.onceDomainRefCounts.keys(),
            readOnly: readOnlyMode,
          });
        } catch (error) {
          console.error(
            `[opencode-sandbox] Warning: Failed to update sandbox configuration: ${error}`,
          );
        }
      };

      const permissions = new PermissionCoordinator({
        ctx,
        defaultCwd,
        allowances,
        getConfig,
        getSessionCwd,
        isEnabled: () => sandboxEnabled,
        isInitialized: () => sandboxInitialized,
        isReadOnly: () => readOnlyMode,
        async refreshSandbox(config = getConfig()) {
          refreshSandbox(config);
        },
      });

      const runtime: SandboxHooksRuntime = {
        permissions,
        sandboxManager,
        nodeVersion,
        sessionCwds,
        pendingToolShellQueue,
        isEnabled: () => sandboxEnabled,
        isInitialized: () => sandboxInitialized,
        isReadOnly: () => readOnlyMode,
        getConfig,
        getSessionCwd,
        consumePendingToolShell(cwd, command) {
          const canonicalCwd = canonicalizePath(cwd, defaultCwd);
          const idx = pendingToolShellQueue.findIndex(
            (entry) =>
              entry.command === command && (entry.cwd === cwd || entry.cwd === canonicalCwd),
          );
          if (idx === -1) return false;
          pendingToolShellQueue.splice(idx, 1);
          return true;
        },
        async emitNotify(variant: NotifyVariant, message: string, title?: string) {
          try {
            await rpcRegistration?.events.emit("notify", {
              variant,
              message,
              ...(title ? { title } : {}),
            });
          } catch {
            // Ignore RPC event errors when no clients are subscribed.
          }
        },
        enableSandbox(setProxyEnvironment) {
          if (sandboxEnabled) {
            return Promise.resolve({ ok: false, message: "Sandbox is already enabled" });
          }
          if (enableInFlight) {
            return enableInFlight;
          }

          const epoch = ++lifecycleEpoch;
          enableInFlight = (async () => {
            const config = getConfig();
            if (!supportsSandboxPlatform(platform)) {
              const msg = `Sandbox not supported on ${platform}`;
              console.warn(`[opencode-sandbox] ${msg}`);
              await runtime.emitNotify("warning", msg, "Sandbox");
              return { ok: false, message: msg };
            }

            try {
              await initializeSandbox(sandboxManager, {
                config,
                allowances,
                platform,
                baseCwd: defaultCwd,
                extraDomains: permissions.onceDomainRefCounts.keys(),
                readOnly: readOnlyMode,
              });
              if (epoch !== lifecycleEpoch) {
                await resetSandboxManager(sandboxManager, true);
                return { ok: false, message: "Sandbox enable aborted" };
              }
              if (setProxyEnvironment && supportsNodeEnvProxy(nodeVersion)) {
                process.env.NODE_USE_ENV_PROXY ??= "1";
              }
              sandboxEnabled = true;
              sandboxInitialized = true;

              const allDomainsWarning = getAllDomainsWarning(config);
              if (allDomainsWarning) {
                console.warn(`[opencode-sandbox] ${allDomainsWarning}`);
                await runtime.emitNotify("warning", allDomainsWarning, "Sandbox");
              }
              const globWarning = getLinuxUnenforcedGlobsWarning(config, platform);
              if (globWarning) {
                console.warn(`[opencode-sandbox] ${globWarning}`);
                await runtime.emitNotify("warning", globWarning, "Sandbox");
              }

              return { ok: true, message: "Sandbox enabled" };
            } catch (error) {
              sandboxEnabled = false;
              const msg = `Sandbox initialization failed: ${error instanceof Error ? error.message : String(error)}`;
              console.error(`[opencode-sandbox] ${msg}`);
              await runtime.emitNotify("error", msg, "Sandbox");
              return { ok: false, message: msg };
            } finally {
              enableInFlight = undefined;
            }
          })();

          return enableInFlight;
        },
        async disableSandbox() {
          if (!sandboxEnabled && !enableInFlight) {
            return { ok: false, message: "Sandbox is already disabled" };
          }
          lifecycleEpoch++;
          if (enableInFlight) {
            await enableInFlight.catch(() => {});
          }
          sandboxEnabled = false;
          permissions.cancelPendingPrompts();
          await resetSandboxManager(sandboxManager, sandboxInitialized);
          sandboxInitialized = false;
          permissions.clearOnceDomains();
          clearSessionAllowances(allowances);
          readOnlyMode = false;
          return { ok: true, message: "Sandbox disabled" };
        },
        async setReadOnly(next?: boolean) {
          if (!sandboxEnabled) {
            readOnlyMode = false;
            return {
              readOnly: false,
              message: "Enable the sandbox before turning on read-only mode",
            };
          }
          readOnlyMode = typeof next === "boolean" ? next : !readOnlyMode;
          refreshSandbox(getConfig());
          return {
            readOnly: readOnlyMode,
            message: readOnlyMode
              ? "Sandbox read-only mode enabled (all writes blocked)"
              : "Sandbox read-only mode disabled",
          };
        },
        async resetSessionGrants() {
          const cleared = permissions.getSessionGrantCount();
          permissions.clearOnceDomains();
          clearSessionAllowances(allowances);
          refreshSandbox(getConfig());
          return {
            cleared,
            message:
              cleared > 0
                ? `Cleared ${cleared} session sandbox allowance${cleared === 1 ? "" : "s"}`
                : "No session sandbox allowances to clear",
          };
        },
      };

      const eventController = new AbortController();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["permission.asked", "permission.replied", "session.deleted"],
            signal: eventController.signal,
          })) {
            if (
              event.location?.directory &&
              canonicalizePath(event.location.directory) !== defaultCwd
            ) {
              continue;
            }
            if (event.type === "permission.asked") {
              permissions.onPermissionAsked(event.data.id, event.data.metadata);
            } else if (event.type === "permission.replied") {
              permissions.onPermissionReplied(event.data.requestID, event.data.reply);
            } else if (event.type === "session.deleted") {
              sessionCwds.delete(event.data.sessionID);
            }
          }
        } catch {
          // Subscription aborted during plugin teardown.
        }
      })();

      rpcRegistration = await ctx.rpc.register(SandboxRpc, {
        status: async () => {
          const config = getConfig();
          const paths = getConfigPaths(defaultCwd);
          return {
            enabled: sandboxEnabled,
            initialized: sandboxInitialized,
            readOnly: readOnlyMode,
            sessionGrantCount: permissions.getSessionGrantCount(),
            projectPath: paths.projectPath,
            globalPath: paths.globalPath,
            projectConfigExists: existsSync(paths.projectPath),
            globalConfigExists: existsSync(paths.globalPath),
            summary: formatSandboxStatus(config, sandboxEnabled),
            details: formatSandboxConfiguration(
              config,
              paths,
              allowances,
              sandboxEnabled,
            ),
            auditLog: permissions.getAuditLog(),
            settings: {
              enabled: config.enabled ?? true,
              sandboxUserShell: config.sandboxUserShell ?? true,
              persistAlwaysTo: config.persistAlwaysTo ?? "project",
              allowedDomains: config.network?.allowedDomains ?? [],
              allowRead: config.filesystem?.allowRead ?? [],
              allowWrite: config.filesystem?.allowWrite ?? [],
              denyWrite: config.filesystem?.denyWrite ?? [],
            },
          };
        },
        toggle: async () => {
          const res = sandboxEnabled
            ? await runtime.disableSandbox()
            : await runtime.enableSandbox(false);
          if (res.ok) {
            await runtime.emitNotify(
              sandboxEnabled ? "info" : "warning",
              res.message,
              "Sandbox",
            );
          }
          return { enabled: sandboxEnabled, message: res.message };
        },
        setReadOnly: async (input) => {
          const data = isRecord(input) ? input : {};
          const res = await runtime.setReadOnly(
            typeof data.readOnly === "boolean" ? data.readOnly : undefined,
          );
          await runtime.emitNotify(sandboxEnabled ? "info" : "warning", res.message, "Sandbox");
          return res;
        },
        resetSession: async () => {
          const res = await runtime.resetSessionGrants();
          await runtime.emitNotify("info", res.message, "Sandbox");
          return res;
        },
        updateSettings: async (input) => {
          const data = isRecord(input) ? input : {};
          const scope = data.scope === "global" ? "global" : "project";
          const enabled = typeof data.enabled === "boolean" ? data.enabled : undefined;
          const sandboxUserShell =
            typeof data.sandboxUserShell === "boolean" ? data.sandboxUserShell : undefined;
          const persistAlwaysTo: PersistScope | undefined =
            data.persistAlwaysTo === "project" ||
            data.persistAlwaysTo === "global" ||
            data.persistAlwaysTo === "session"
              ? data.persistAlwaysTo
              : undefined;
          const paths = getConfigPaths(defaultCwd);
          const targetPath = scope === "global" ? paths.globalPath : paths.projectPath;
          try {
            updateConfigSettings(targetPath, {
              ...(enabled !== undefined ? { enabled } : {}),
              ...(sandboxUserShell !== undefined ? { sandboxUserShell } : {}),
              ...(persistAlwaysTo !== undefined ? { persistAlwaysTo } : {}),
            });
            if (enabled !== undefined) {
              if (enabled && !sandboxEnabled) {
                const res = await runtime.enableSandbox(false);
                if (!res.ok) return { ok: false, message: res.message };
              } else if (!enabled && sandboxEnabled) {
                await runtime.disableSandbox();
              }
            } else {
              refreshSandbox(getConfig());
            }
            const msg = `Saved sandbox settings to ${scope} config`;
            await runtime.emitNotify("info", msg, "Sandbox");
            return { ok: true, message: msg };
          } catch (error) {
            const msg = `Failed to save settings: ${error instanceof Error ? error.message : String(error)}`;
            await runtime.emitNotify("error", msg, "Sandbox");
            return { ok: false, message: msg };
          }
        },
      });

      const initialConfig = getConfig();
      const toolRegistration =
        initialConfig.enableAccessRequestTool === true
          ? await registerAccessTools(ctx, runtime)
          : undefined;
      const commandRegistration = await registerCommands(ctx, runtime);
      const [toolBeforeReg, toolAfterReg, shellHookReg] = await registerExecutionHooks(
        ctx,
        runtime,
      );

      if (isEnvNoSandbox()) {
        console.warn("[opencode-sandbox] Sandbox disabled via OPENCODE_NO_SANDBOX");
      } else if (!initialConfig.enabled) {
        console.info("[opencode-sandbox] Sandbox disabled via config");
      } else {
        await runtime.enableSandbox(true);
      }

      return async () => {
        lifecycleEpoch++;
        eventController.abort();
        sandboxEnabled = false;
        permissions.cancelPendingPrompts();
        await Promise.allSettled([
          shellHookReg.dispose(),
          toolBeforeReg.dispose(),
          toolAfterReg.dispose(),
          commandRegistration.dispose(),
          toolRegistration?.dispose(),
          rpcRegistration?.dispose(),
        ]);
        await resetSandboxManager(sandboxManager, sandboxInitialized);
        sandboxInitialized = false;
      };
    },
  });
}
