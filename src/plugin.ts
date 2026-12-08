import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createSandboxManager, type ISandboxManager } from "@bramvanoploo/sandbox-runtime";
import { Plugin } from "@opencode/plugin";
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import type { RpcRegistration } from "@opencode/plugin/promise/rpc";

import {
  createPluginUpdateTracker,
  detectCompanionPlugins,
  getOpenCodeConfigCandidates,
  installCompanionPlugins,
  UPDATE_CHECK_INTERVAL_MS,
  type CompanionPluginId,
  type LoadedPluginInfo,
  type TriadPluginId,
} from "./companions.js";

import {
  DEFAULT_CONFIG,
  getConfigPaths,
  getProjectOverrideKeys,
  getProjectRules,
  hasProjectIgnoredSetting,
  loadConfig,
  mergeConfigLayers,
  parseAllowedPorts,
  readConfigLayer,
  resetConfigSettings,
  updateConfigSettings,
  type PersistScope,
  type SandboxConfig,
} from "./config.js";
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
import { canonicalizePath, findMalformedGlobPatterns } from "./policy.js";
import { isRecord, SandboxRpc, TRIAD_PLUGIN_IDS } from "./rpc.js";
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
  installPlugin?: (packageName: string) => Promise<void>;
  updatePlugin?: (packageName: string) => Promise<void>;
  fetchLatestVersion?: (packageName: string) => Promise<string | undefined>;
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

function toSettingsSnapshot(config: SandboxConfig) {
  return {
    enabled: config.enabled ?? true,
    sandboxUserShell: config.sandboxUserShell ?? true,
    enableAccessRequestTool: config.enableAccessRequestTool ?? false,
    showBubble: config.showBubble !== false,
    showHeaderButton: config.showHeaderButton !== false,
    loadProjectConfig: config.loadProjectConfig ?? true,
    persistAlwaysTo: config.persistAlwaysTo ?? "session",
    networkDisabled: config.network?.disabled === true,
    allowLocalBinding: config.network?.allowLocalBinding === true,
    allowAllUnixSockets: config.network?.allowAllUnixSockets === true,
    allowSSHAgentSocket: config.network?.allowSSHAgentSocket === true,
    sshProxy: config.network?.sshProxy !== false,
    filesystemDisabled: config.filesystem?.disabled === true,
    denyMandatoryCwdFiles: config.filesystem?.denyMandatoryCwdFiles !== false,
    allowedDomains: config.network?.allowedDomains ?? [],
    deniedDomains: config.network?.deniedDomains ?? [],
    allowedPorts: config.network?.allowedPorts ?? [],
    allowUnixSockets: config.network?.allowUnixSockets ?? [],
    allowRead: config.filesystem?.allowRead ?? [],
    denyRead: config.filesystem?.denyRead ?? [],
    allowWrite: config.filesystem?.allowWrite ?? [],
    denyWrite: config.filesystem?.denyWrite ?? [],
    ignoreViolations: Object.entries(config.ignoreViolations ?? {}).map(([cmd, paths]) => {
      const list = Array.isArray(paths)
        ? paths.join(", ")
        : typeof paths === "string"
          ? paths
          : "";
      return `${cmd}: ${list}`;
    }),
  };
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
      let disableInFlight: Promise<{ ok: boolean; message: string }> | undefined;
      const allowances: SessionAllowances = { domains: [], readPaths: [], writePaths: [] };
      const pendingToolShellQueue: Array<{ id: string; cwd: string; command: string }> = [];
      const sessionCwds = new Map<string, string>();
      let rpcRegistration: RpcRegistration<typeof SandboxRpc> | undefined;

      const ignoredSafetyOverrides: string[] = [];
      const configIssues: string[] = [];
      const getConfig = (): SandboxConfig =>
        loadConfig(defaultCwd, pluginOptions, ignoredSafetyOverrides, configIssues);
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
        platform,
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
          // Keep the marker in pendingToolShellQueue until execute.after's
          // dropQueuedToolShells removes it, so a colliding user shell cannot
          // consume the marker and cause an AI shell to run unsandboxed.
          const entry = pendingToolShellQueue.find(
            (item) =>
              item.command === command && (item.cwd === cwd || item.cwd === canonicalCwd),
          );
          return entry?.id;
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
          if (sandboxEnabled && !disableInFlight) {
            return Promise.resolve({ ok: false, message: "Sandbox is already enabled" });
          }
          if (enableInFlight) {
            return enableInFlight;
          }

          const epoch = ++lifecycleEpoch;
          enableInFlight = (async () => {
            if (disableInFlight) {
              await disableInFlight.catch(() => {});
              if (epoch !== lifecycleEpoch || sandboxEnabled) {
                return { ok: false, message: "Sandbox enable aborted" };
              }
            }
            const config = getConfig();
            if (!supportsSandboxPlatform(platform)) {
              const msg = `Sandbox not supported on ${platform}`;
              console.warn(`[opencode-sandbox] ${msg}`);
              await runtime.emitNotify("warning", msg, "Sandbox");
              return { ok: false, message: msg };
            }

            try {
              await initializeSandbox(
                sandboxManager,
                {
                  config,
                  allowances,
                  platform,
                  baseCwd: defaultCwd,
                  extraDomains: permissions.onceDomainRefCounts.keys(),
                  readOnly: readOnlyMode,
                },
                async ({ host, port }) => {
                  const latest = getConfig();
                  const outcome = permissions.evaluateDomainAccess(host, port, latest);
                  if (outcome.decision === "deny") {
                    permissions.recordDeniedNetwork(`${host}:${port ?? "unknown"}`, outcome.detail);
                    return false;
                  }
                  if (outcome.decision === "prompt") {
                    permissions.recordDeniedNetwork(`${host}:${port ?? "unknown"}`, "domain not allowed");
                    return false;
                  }
                  permissions.recordAllowedNetwork(`${host}:${port ?? "unknown"}`, outcome.detail);
                  return true;
                },
              );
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
              const malformedGlobs = [
                ...findMalformedGlobPatterns(config.filesystem?.denyWrite ?? [], defaultCwd),
                ...findMalformedGlobPatterns(config.filesystem?.denyRead ?? [], defaultCwd),
              ];
              if (malformedGlobs.length > 0) {
                const msg =
                  `Malformed glob pattern(s) never match anything and protect nothing: ` +
                  `${[...new Set(malformedGlobs)].join(", ")}. ` +
                  `Check deny rules for typos such as an invalid character range like [z-a].`;
                console.warn(`[opencode-sandbox] ${msg}`);
                await runtime.emitNotify("warning", msg, "Sandbox");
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
        disableSandbox() {
          if (disableInFlight) return disableInFlight;
          if (!sandboxEnabled && !enableInFlight) {
            return Promise.resolve({ ok: false, message: "Sandbox is already disabled" });
          }
          lifecycleEpoch++;
          disableInFlight = (async () => {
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
          })().finally(() => {
            disableInFlight = undefined;
          });
          return disableInFlight;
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
      const sleepWithAbort = (ms: number) =>
        new Promise<void>((resolve) => {
          if (eventController.signal.aborted) {
            resolve();
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            eventController.signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          timer.unref();
          eventController.signal.addEventListener("abort", onAbort, { once: true });
        });
      void (async () => {
        let backoffMs = 100;
        while (!eventController.signal.aborted) {
          try {
            for await (const event of ctx.event.subscribe({
              types: ["permission.asked", "permission.replied", "session.deleted"],
              signal: eventController.signal,
            })) {
              backoffMs = 100;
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
            if (!eventController.signal.aborted) {
              await sleepWithAbort(backoffMs);
              backoffMs = Math.min(backoffMs * 2, 5_000);
            }
          } catch (error) {
            if (eventController.signal.aborted) break;
            console.error("[opencode-sandbox] Event subscription error; retrying:", error);
            await sleepWithAbort(backoffMs);
            backoffMs = Math.min(backoffMs * 2, 5_000);
          }
        }
      })();

      const updateTracker = createPluginUpdateTracker("opencode-sandbox", {
        fetchLatestVersion: deps.fetchLatestVersion,
        updatePlugin: deps.updatePlugin,
      });

      const getLoadedPlugins = async (): Promise<ReadonlyArray<LoadedPluginInfo>> => {
        try {
          const pluginApi = (ctx as unknown as {
            plugin?: { list?: () => Promise<{ data?: ReadonlyArray<LoadedPluginInfo> }> };
          }).plugin;
          const listed = await pluginApi?.list?.();
          if (Array.isArray(listed?.data)) return listed.data;
        } catch {
          // Ignore plugin list errors.
        }
        return [];
      };

      const runSilentUpdateCheck = () => {
        void getLoadedPlugins()
          .then((plugins) => updateTracker.checkAll(plugins))
          .catch(() => {});
      };
      runSilentUpdateCheck();
      const updateTimer = setInterval(runSilentUpdateCheck, UPDATE_CHECK_INTERVAL_MS);
      updateTimer.unref?.();

      const getCompanionStatuses = async (
        paths = getConfigPaths(defaultCwd),
        preloadedPlugins?: ReadonlyArray<LoadedPluginInfo>,
      ) => {
        const loadedPlugins = preloadedPlugins ?? (await getLoadedPlugins());
        const raw = detectCompanionPlugins(
          loadedPlugins,
          getOpenCodeConfigCandidates(dirname(paths.globalPath), defaultCwd),
        );
        return updateTracker.enrichCompanions(raw, loadedPlugins);
      };

      let pluginOpInFlight: Promise<{ ok: boolean; message: string }> | null = null;
      const enqueuePluginOp = async (
        op: () => Promise<{ ok: boolean; message: string }>,
      ): Promise<{ ok: boolean; message: string }> => {
        const next = (pluginOpInFlight ? pluginOpInFlight.catch(() => undefined) : Promise.resolve()).then(op);
        pluginOpInFlight = next;
        try {
          return await next;
        } finally {
          if (pluginOpInFlight === next) pluginOpInFlight = null;
        }
      };

      rpcRegistration = await ctx.rpc.register(SandboxRpc, {
        status: async () => {
          const config = getConfig();
          const paths = getConfigPaths(defaultCwd);
          const globalOnlyConfig = mergeConfigLayers(
            DEFAULT_CONFIG,
            readConfigLayer(paths.globalPath),
            {},
          );
          const rawProjectLayer =
            globalOnlyConfig.loadProjectConfig !== false && existsSync(paths.projectPath)
              ? readConfigLayer(paths.projectPath)
              : {};
          const projectOverrideKeys = getProjectOverrideKeys(rawProjectLayer);
          const projectRules = getProjectRules(rawProjectLayer);
          const loadedPlugins = await getLoadedPlugins();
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
            ...(() => {
              const logPath = permissions.getAuditLogPath() ?? "";
              return { logPath, logExists: logPath ? existsSync(logPath) : false };
            })(),
            settings: toSettingsSnapshot(config),
            globalSettings: toSettingsSnapshot(globalOnlyConfig),
            projectOverrideKeys,
            projectRules,
            companions: await getCompanionStatuses(paths, loadedPlugins),
            selfUpdate: updateTracker.getSelfStatus(loadedPlugins),
          };
        },
        clearLog: async () => {
          await permissions.clearAuditLog();
          return { ok: true, message: "Cleared sandbox audit log" };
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
          const optBool = (key: string): boolean | undefined =>
            typeof data[key] === "boolean" ? (data[key] as boolean) : undefined;
          const optStrings = (key: string): string[] | undefined =>
            Array.isArray(data[key])
              ? data[key].filter((v): v is string => typeof v === "string")
              : undefined;
          const rawIgnore = optStrings("ignoreViolations");
          let ignoreViolations: Record<string, string[]> | undefined;
          if (rawIgnore) {
            ignoreViolations = Object.create(null) as Record<string, string[]>;
            for (const line of rawIgnore) {
              const idx = line.indexOf(":");
              const cmd = idx === -1 ? "" : line.slice(0, idx).trim();
              if (
                !cmd ||
                cmd === "__proto__" ||
                cmd === "constructor" ||
                cmd === "prototype"
              ) {
                const msg = 'Invalid ignoreViolations entry (expected "command: path1, path2")';
                await runtime.emitNotify("error", msg, "Sandbox");
                return { ok: false, message: msg };
              }
              const pathsList = line
                .slice(idx + 1)
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean);
              if (pathsList.length === 0) {
                const msg = 'Invalid ignoreViolations entry (expected "command: path1, path2")';
                await runtime.emitNotify("error", msg, "Sandbox");
                return { ok: false, message: msg };
              }
              ignoreViolations[cmd] = pathsList;
            }
          }
          const enabled = optBool("enabled");
          const persistAlwaysTo: PersistScope | undefined =
            data.persistAlwaysTo === "project" ||
            data.persistAlwaysTo === "global" ||
            data.persistAlwaysTo === "session"
              ? data.persistAlwaysTo
              : undefined;
          const allowedPorts =
            data.allowedPorts !== undefined ? parseAllowedPorts(data.allowedPorts) : undefined;
          if (data.allowedPorts !== undefined && allowedPorts === undefined) {
            const msg = "Invalid port number (must be integer 1-65535)";
            await runtime.emitNotify("error", msg, "Sandbox");
            return { ok: false, message: msg };
          }
          const paths = getConfigPaths(defaultCwd);
          const resetKeys = optStrings("resetKeys");
          const isResetAll = scope === "project" && data.resetAll === true;
          if (isResetAll || (scope === "project" && resetKeys && resetKeys.length > 0)) {
            try {
              // resetAll removes every tracked override key, never the whole
              // file: untracked keys are inert (the loader prunes or ignores
              // them) and deleting them is not "reset overrides".
              const keys = isResetAll
                ? getProjectOverrideKeys(readConfigLayer(paths.projectPath))
                : resetKeys!;
              if (keys.length > 0) resetConfigSettings(paths.projectPath, keys);
              refreshSandbox(getConfig());
              const msg = isResetAll
                ? "Reset all project sandbox overrides to global defaults"
                : "Reset project setting to global default";
              await runtime.emitNotify("info", msg, "Sandbox");
              return { ok: true, message: msg };
            } catch (error) {
              const msg = `Failed to reset project settings: ${error instanceof Error ? error.message : String(error)}`;
              await runtime.emitNotify("error", msg, "Sandbox");
              return { ok: false, message: msg };
            }
          }
          let targetPath = scope === "global" ? paths.globalPath : paths.projectPath;
          let effectiveScope = scope;
          // Settings the project layer ignores on load (see
          // PROJECT_IGNORED_SETTINGS in config.ts) would save silently to
          // nowhere: persist globally instead.
          if (scope === "project" && hasProjectIgnoredSetting(data)) {
            targetPath = paths.globalPath;
            effectiveScope = "global";
          }
          try {
            updateConfigSettings(targetPath, {
              enabled,
              sandboxUserShell: optBool("sandboxUserShell"),
              enableAccessRequestTool: optBool("enableAccessRequestTool"),
              showBubble: optBool("showBubble"),
              showHeaderButton: optBool("showHeaderButton"),
              loadProjectConfig: optBool("loadProjectConfig"),
              persistAlwaysTo,
              networkDisabled: optBool("networkDisabled"),
              allowLocalBinding: optBool("allowLocalBinding"),
              allowAllUnixSockets: optBool("allowAllUnixSockets"),
              allowSSHAgentSocket: optBool("allowSSHAgentSocket"),
              sshProxy: optBool("sshProxy"),
              filesystemDisabled: optBool("filesystemDisabled"),
              denyMandatoryCwdFiles: optBool("denyMandatoryCwdFiles"),
              allowedDomains: optStrings("allowedDomains"),
              deniedDomains: optStrings("deniedDomains"),
              allowedPorts,
              allowUnixSockets: optStrings("allowUnixSockets"),
              allowRead: optStrings("allowRead"),
              denyRead: optStrings("denyRead"),
              allowWrite: optStrings("allowWrite"),
              denyWrite: optStrings("denyWrite"),
              ignoreViolations,
            });
            if (enabled === true && !sandboxEnabled) {
              const res = await runtime.enableSandbox(false);
              if (!res.ok) return { ok: false, message: res.message };
            } else if (enabled === false && sandboxEnabled) {
              await runtime.disableSandbox();
            } else {
              refreshSandbox(getConfig());
            }
            const msg = `Saved sandbox settings to ${effectiveScope} config`;
            await runtime.emitNotify("info", msg, "Sandbox");
            return { ok: true, message: msg };
          } catch (error) {
            const msg = `Failed to save settings: ${error instanceof Error ? error.message : String(error)}`;
            await runtime.emitNotify("error", msg, "Sandbox");
            return { ok: false, message: msg };
          }
        },
        createProjectConfig: async () => {
          const paths = getConfigPaths(defaultCwd);
          try {
            mkdirSync(dirname(paths.projectPath), { recursive: true });
            // Empty starter config: every setting falls back to its default.
            writeFileSync(paths.projectPath, "{}\n", { encoding: "utf-8", mode: 0o600, flag: "wx" });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") {
              return {
                path: paths.projectPath,
                created: false,
                failed: false,
                message: "Project sandbox.json already exists.",
              };
            }
            const msg = `Failed to create project sandbox.json: ${error instanceof Error ? error.message : String(error)}`;
            await runtime.emitNotify("error", msg, "Sandbox");
            return { path: paths.projectPath, created: false, failed: true, message: msg };
          }
          const msg = "Created project sandbox.json.";
          await runtime.emitNotify("info", msg, "Sandbox");
          return { path: paths.projectPath, created: true, failed: false, message: msg };
        },
        installCompanion: async (input) => {
          const data = isRecord(input) ? input : {};
          if (typeof data.id !== "string" || !data.id) {
            const result = { ok: false, message: "Missing companion plugin id." };
            await runtime.emitNotify("error", result.message, "Sandbox");
            return result;
          }
          const id = data.id as CompanionPluginId | "all";
          return enqueuePluginOp(async () => {
            const statuses = await getCompanionStatuses();
            const result = await installCompanionPlugins(id, statuses, deps.installPlugin);
            await runtime.emitNotify(result.ok ? "info" : "error", result.message, "Sandbox");
            return result;
          });
        },
        checkUpdates: async () => {
          const loadedPlugins = await getLoadedPlugins();
          await updateTracker.checkAll(loadedPlugins, true);
          const comps = await getCompanionStatuses(getConfigPaths(defaultCwd), loadedPlugins);
          const self = updateTracker.getSelfStatus(loadedPlugins);
          const updatesAvailable =
            (self.updateAvailable ? 1 : 0) + comps.filter((c) => c.updateAvailable).length;
          return { ok: true, updatesAvailable };
        },
        updatePlugin: async (input) => {
          const data = isRecord(input) ? input : {};
          const rawId = data.id;
          if (
            rawId !== "all" &&
            !TRIAD_PLUGIN_IDS.includes(rawId as TriadPluginId)
          ) {
            return { ok: false, message: `Invalid plugin id: ${String(rawId ?? "")}.` };
          }
          return enqueuePluginOp(async () => {
            const result = await updateTracker.updateTarget(
              rawId as TriadPluginId | "all",
              await getLoadedPlugins(),
            );
            await runtime.emitNotify(result.ok ? "info" : "error", result.message, "Sandbox");
            return result;
          });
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

      if (ignoredSafetyOverrides.length > 0) {
        const msg =
          `Sandbox config cannot weaken these protections (ignored): ` +
          `${ignoredSafetyOverrides.join(", ")}. ` +
          `Set them in the global sandbox.json instead.`;
        console.warn(`[opencode-sandbox] ${msg}`);
        await runtime.emitNotify("warning", msg, "Sandbox");
      }

      for (const issue of configIssues) {
        console.warn(`[opencode-sandbox] ${issue}`);
        await runtime.emitNotify("warning", issue, "Sandbox");
      }

      return async () => {
        clearInterval(updateTimer);
        lifecycleEpoch++;
        eventController.abort();
        await Promise.allSettled([enableInFlight, disableInFlight]);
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
        await permissions.flushAuditLog();
      };
    },
  });
}
