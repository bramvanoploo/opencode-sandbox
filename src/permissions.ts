import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";

import {
  AuditLog,
  type AuditAction,
  type AuditEntry,
  type AuditKind,
} from "./audit-log.js";

import {
  addDomainToConfig,
  addReadPathToConfig,
  MANDATORY_SECURITY_DENY_WRITE,
  addWritePathToConfig,
  getConfigPaths,
  type PersistScope,
  type SandboxConfig,
} from "./config.js";
import {
  canonicalizePath,
  decideReadPolicy,
  decideWritePolicy,
  domainIsAllowed,
  extractDomainsFromCommand,
  matchesPattern,
} from "./policy.js";
import {
  type EffectiveAllowances,
  resolveAllowances,
  type SessionAllowances,
} from "./sandbox-runtime.js";

export type PermissionKind = "domain" | "read" | "write";
export type PermissionReplyValue = "once" | "always" | "reject";

export interface ToolCallMeta {
  sessionID: string;
  agent?: string;
  messageID?: string;
  callID?: string;
}

export interface GrantResult {
  persisted: boolean;
  error?: string;
  configKey: string;
}

interface KindDescriptor {
  readonly action: "sandbox_domain" | "sandbox_read" | "sandbox_write";
  readonly configKey: string;
  selectList: (allowances: SessionAllowances) => string[];
  persist: (configPath: string, value: string) => void;
  isAllowed: (target: string, effective: EffectiveAllowances, defaultCwd: string) => boolean;
  isExplicitlyDenied: (
    target: string,
    config: SandboxConfig,
    defaultCwd: string,
    effective: EffectiveAllowances,
  ) => boolean;
}

const KIND_DESCRIPTORS: Record<PermissionKind, KindDescriptor> = {
  domain: {
    action: "sandbox_domain",
    configKey: "allowedDomains",
    selectList: (a) => a.domains,
    persist: addDomainToConfig,
    isAllowed: (target, effective) => domainIsAllowed(target, effective.domains),
    isExplicitlyDenied: (target, config) =>
      !config.network?.disabled && domainIsAllowed(target, config.network?.deniedDomains ?? []),
  },
  read: {
    action: "sandbox_read",
    configKey: "allowRead",
    selectList: (a) => a.readPaths,
    persist: addReadPathToConfig,
    isAllowed: (target, effective, defaultCwd) =>
      matchesPattern(target, effective.readPaths, defaultCwd),
    isExplicitlyDenied: (target, config, defaultCwd, effective) =>
      decideReadPolicy(target, effective.readPaths, config.filesystem?.denyRead ?? [], defaultCwd) ===
      "deny",
  },
  write: {
    action: "sandbox_write",
    configKey: "allowWrite",
    selectList: (a) => a.writePaths,
    persist: addWritePathToConfig,
    isAllowed: (target, effective, defaultCwd) =>
      matchesPattern(target, effective.writePaths, defaultCwd),
    isExplicitlyDenied: (target, config, defaultCwd) =>
      matchesPattern(target, config.filesystem?.denyWrite ?? [], defaultCwd),
  },
};

function delay(ms: number): Promise<undefined> {
  return new Promise((resolve) => setTimeout(() => resolve(undefined), ms));
}

export function redactShellSecrets(command: string): string {
  return command
    .replace(/(https?|socks5h?|ssh):\/\/([^/\s@:]+):([^/\s@]+)@/gi, "$1://$2:***@")
    .replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)\S+/gi, "$1***")
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s]+)/gi,
      "$1***",
    );
}

export function sandboxDenyError(
  noun: string,
  target: string,
  ruleKey: "denyRead" | "denyWrite" | "deniedDomains" | "allowedPorts",
  defaultCwd: string,
): ToolError {
  const { projectPath, globalPath } = getConfigPaths(defaultCwd);
  return new ToolError({
    message:
      `Sandbox: ${noun} access denied for "${target}" (in ${ruleKey}). ` +
      `To change this, edit ${ruleKey} in:\n  ${projectPath}\n  ${globalPath}`,
  });
}

export type { AuditAction, AuditEntry, AuditKind };

export interface PermissionCoordinatorOptions {
  ctx: PluginContext;
  defaultCwd: string;
  allowances: SessionAllowances;
  getConfig: () => SandboxConfig;
  getSessionCwd: (sessionID?: string) => string;
  isEnabled: () => boolean;
  isInitialized: () => boolean;
  isReadOnly: () => boolean;
  refreshSandbox: (config?: SandboxConfig) => Promise<void>;
  auditLogPath?: string;
}

export class PermissionCoordinator {
  private readonly ctx: PluginContext;
  readonly defaultCwd: string;
  readonly allowances: SessionAllowances;
  private readonly getConfigFn: () => SandboxConfig;
  private readonly getSessionCwdFn: (sessionID?: string) => string;
  private readonly isEnabledFn: () => boolean;
  private readonly isInitializedFn: () => boolean;
  private readonly isReadOnlyFn: () => boolean;
  private readonly refreshSandboxFn: (config?: SandboxConfig) => Promise<void>;

  readonly onceDomainRefCounts = new Map<string, number>();
  private readonly callOnceDomains = new Map<string, string[]>();
  private readonly auditLog: AuditLog;

  private readonly askedTokens = new Set<string>();
  private readonly permissionIdToToken = new Map<string, string>();
  private readonly replyByToken = new Map<string, PermissionReplyValue>();
  private readonly replyWaiters = new Map<
    string,
    { resolve: (reply: PermissionReplyValue) => void }
  >();
  private readonly cancelWaiters = new Map<string, (err: Error) => void>();

  private promptTail: Promise<void> = Promise.resolve();
  private persistTail: Promise<void> = Promise.resolve();
  private promptEpoch = 0;

  constructor(options: PermissionCoordinatorOptions) {
    this.ctx = options.ctx;
    this.defaultCwd = options.defaultCwd;
    this.allowances = options.allowances;
    this.getConfigFn = options.getConfig;
    this.getSessionCwdFn = options.getSessionCwd;
    this.isEnabledFn = options.isEnabled;
    this.isInitializedFn = options.isInitialized;
    this.isReadOnlyFn = options.isReadOnly;
    this.refreshSandboxFn = options.refreshSandbox;
    const logPath =
      options.auditLogPath ??
      join(dirname(getConfigPaths(options.defaultCwd).globalPath), "sandbox-audit.jsonl");
    this.auditLog = new AuditLog({ logPath });
  }

  private recordAudit(
    kind: AuditKind,
    target: string,
    action: AuditAction,
    detail?: string,
  ): void {
    this.auditLog.record(kind, target, action, detail);
  }

  getAuditLog(): AuditEntry[] {
    return this.auditLog.getEntries();
  }

  getAuditLogPath(): string | undefined {
    return this.auditLog.getLogPath();
  }

  flushAuditLog(): Promise<void> {
    return this.auditLog.flush();
  }

  clearAuditLog(): Promise<void> {
    return this.auditLog.clear();
  }

  recordAllowedNetwork(target: string, detail: string): void {
    this.recordAudit("domain", target, "allowed", detail);
  }

  recordDeniedNetwork(target: string, detail: string): void {
    this.recordAudit("domain", target, "denied", detail);
  }

  recordShellSandboxed(command: string): void {
    const trimmed = redactShellSecrets(command).trim().replace(/\s+/g, " ");
    const summary = trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed;
    this.recordAudit("shell", summary || "(empty)", "allowed", "os-sandbox");
  }

  getSessionGrantCount(): number {
    return (
      this.allowances.domains.length +
      this.allowances.readPaths.length +
      this.allowances.writePaths.length +
      this.onceDomainRefCounts.size
    );
  }

  effectiveAllowances(config: SandboxConfig): EffectiveAllowances {
    return resolveAllowances(config, this.allowances, this.onceDomainRefCounts.keys());
  }

  readPolicy(filePath: string, config: SandboxConfig): "allow" | "deny" | "prompt" {
    return decideReadPolicy(
      filePath,
      this.effectiveAllowances(config).readPaths,
      config.filesystem?.denyRead ?? [],
      this.defaultCwd,
    );
  }

  isCurrentlyAllowed(kind: PermissionKind, target: string, config: SandboxConfig): boolean {
    return KIND_DESCRIPTORS[kind].isAllowed(target, this.effectiveAllowances(config), this.defaultCwd);
  }

  onPermissionAsked(permissionId: string, metadata: Record<string, unknown> | undefined): void {
    const token = metadata?.sandboxRequestId;
    if (typeof token === "string") {
      this.askedTokens.add(token);
      this.permissionIdToToken.set(permissionId, token);
    }
  }

  onPermissionReplied(requestID: string, reply: PermissionReplyValue): void {
    const token = this.permissionIdToToken.get(requestID);
    if (!token) return;
    this.permissionIdToToken.delete(requestID);
    const waiter = this.replyWaiters.get(token);
    if (waiter) {
      this.replyWaiters.delete(token);
      waiter.resolve(reply);
    } else {
      this.replyByToken.set(token, reply);
    }
  }

  cancelPendingPrompts(): void {
    this.promptEpoch++;
    const cancelled = new ToolError({
      message: "Sandbox disabled; permission request cancelled.",
    });
    this.replyWaiters.clear();
    for (const [token, reject] of this.cancelWaiters) {
      this.cancelWaiters.delete(token);
      reject(cancelled);
    }
    this.askedTokens.clear();
    this.permissionIdToToken.clear();
    this.replyByToken.clear();
  }

  clearOnceDomains(): void {
    this.onceDomainRefCounts.clear();
    this.callOnceDomains.clear();
  }

  async grantAllowance(
    kind: PermissionKind,
    value: string,
    scope: PersistScope,
    config: SandboxConfig = this.getConfigFn(),
  ): Promise<GrantResult> {
    const { globalPath, projectPath } = getConfigPaths(this.defaultCwd);
    const targetFile = scope === "project" ? projectPath : globalPath;
    const descriptor = KIND_DESCRIPTORS[kind];
    const list = descriptor.selectList(this.allowances);
    if (!list.includes(value)) list.push(value);

    let persisted = scope === "session";
    let errorMessage: string | undefined;
    if (scope !== "session") {
      try {
        const write = this.persistTail.then(() => {
          descriptor.persist(targetFile, value);
        });
        this.persistTail = write.catch(() => {});
        await write;
        persisted = true;
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
        console.error(`[opencode-sandbox] Warning: ${errorMessage}`);
      }
    }

    await this.refreshSandboxFn(config);
    return {
      persisted,
      configKey: descriptor.configKey,
      ...(errorMessage ? { error: errorMessage } : {}),
    };
  }

  private async retainOnceDomain(
    callID: string,
    domain: string,
    config: SandboxConfig,
  ): Promise<void> {
    const prev = this.onceDomainRefCounts.get(domain) ?? 0;
    this.onceDomainRefCounts.set(domain, prev + 1);
    const list = this.callOnceDomains.get(callID) ?? [];
    list.push(domain);
    this.callOnceDomains.set(callID, list);
    if (prev === 0) {
      await this.refreshSandboxFn(config);
    }
  }

  async releaseOnceDomains(callID: string): Promise<void> {
    const domains = this.callOnceDomains.get(callID);
    if (!domains || domains.length === 0) return;
    this.callOnceDomains.delete(callID);
    let changed = false;
    for (const domain of domains) {
      const count = (this.onceDomainRefCounts.get(domain) ?? 0) - 1;
      if (count <= 0) {
        this.onceDomainRefCounts.delete(domain);
        changed = true;
      } else {
        this.onceDomainRefCounts.set(domain, count);
      }
    }
    if (changed) {
      await this.refreshSandboxFn();
    }
  }

  private async waitForPermissionReply(
    token: string,
    replyPromise: Promise<PermissionReplyValue>,
  ): Promise<PermissionReplyValue | "timeout" | "not-asked"> {
    const immediate = this.replyByToken.get(token);
    if (immediate) return immediate;

    if (this.askedTokens.has(token)) {
      return Promise.race([replyPromise, delay(1000).then(() => "timeout" as const)]);
    }

    const settled = await Promise.race([replyPromise, delay(0)]);
    if (settled) return settled;

    if (this.askedTokens.has(token)) {
      return Promise.race([replyPromise, delay(1000).then(() => "timeout" as const)]);
    }
    return "not-asked";
  }

  async assertSandboxPermission({
    kind,
    target,
    meta,
    reason,
    persistOnceForSession = false,
  }: {
    kind: PermissionKind;
    target: string;
    meta: ToolCallMeta;
    reason?: string;
    persistOnceForSession?: boolean;
  }): Promise<"allowed" | "once" | "always"> {
    const startEpoch = this.promptEpoch;
    let result: "allowed" | "once" | "always" = "once";

    const run = this.promptTail.then(async () => {
      if (!this.isEnabledFn() || this.promptEpoch !== startEpoch) {
        throw new ToolError({ message: "Sandbox disabled; permission request cancelled." });
      }

      const latestConfig = this.getConfigFn();
      if (this.isCurrentlyAllowed(kind, target, latestConfig)) {
        result = "allowed";
        return;
      }

      const token = randomUUID();
      const action = KIND_DESCRIPTORS[kind].action;

      const replyPromise = new Promise<PermissionReplyValue>((resolve) => {
        this.replyWaiters.set(token, { resolve });
      });
      const cancelledPromise = new Promise<never>((_resolve, reject) => {
        this.cancelWaiters.set(token, reject);
      });

      try {
        const assertPromise = this.ctx.permission.assert({
          sessionID: meta.sessionID as never,
          ...(meta.agent ? { agent: meta.agent as never } : {}),
          ...(meta.messageID && meta.callID
            ? { source: { type: "tool", messageID: meta.messageID, id: meta.callID } }
            : {}),
          action,
          resources: [target],
          save: latestConfig.persistAlwaysTo === "session" ? [] : [target],
          metadata: {
            sandboxRequestId: token,
            kind,
            target,
            ...(reason ? { reason } : {}),
          },
        });
        assertPromise.catch(() => {});

        try {
          await Promise.race([assertPromise, cancelledPromise]);
        } catch (error) {
          if (this.isEnabledFn() && this.promptEpoch === startEpoch) {
            this.recordAudit(kind, target, "rejected");
          }
          throw error;
        }

        if (!this.isEnabledFn() || this.promptEpoch !== startEpoch) {
          throw new ToolError({ message: "Sandbox disabled; permission request cancelled." });
        }

        const reply = await Promise.race([
          this.waitForPermissionReply(token, replyPromise),
          cancelledPromise,
        ]);

        if (reply === "reject") {
          this.recordAudit(kind, target, "rejected");
          throw new ToolError({
            message: `Sandbox: ${kind} access to "${target}" was rejected.`,
          });
        }

        if (reply === "always") {
          const scope = latestConfig.persistAlwaysTo ?? "session";
          await this.grantAllowance(kind, target, scope, latestConfig);
          this.recordAudit(kind, target, "always", scope);
          result = "always";
          return;
        }

        if (persistOnceForSession) {
          await this.grantAllowance(kind, target, "session", latestConfig);
        } else if (kind === "domain" && meta.callID) {
          await this.retainOnceDomain(meta.callID, target, latestConfig);
        }
        // The user's real reply (possibly "always") never reached us; make the
        // downgrade to "once" visible in the audit log instead of silent.
        this.recordAudit(
          kind,
          target,
          "once",
          reply === "timeout"
            ? 'reply not observed within 1s; defaulted to "once"'
            : reply === "not-asked"
              ? 'no sandbox prompt observed; defaulted to "once"'
              : undefined,
        );
        result = "once";
      } finally {
        this.askedTokens.delete(token);
        this.replyWaiters.delete(token);
        this.cancelWaiters.delete(token);
        this.replyByToken.delete(token);
        for (const [permId, tok] of this.permissionIdToToken) {
          if (tok === token) this.permissionIdToToken.delete(permId);
        }
      }
    });

    this.promptTail = run.catch(() => {});
    await run;
    return result;
  }

  async enforceReadPath(
    targetPath: string,
    config: SandboxConfig,
    meta: ToolCallMeta,
  ): Promise<void> {
    const policy = this.readPolicy(targetPath, config);
    if (policy === "deny") {
      this.recordAudit("read", targetPath, "denied", "denyRead");
      throw sandboxDenyError("read", targetPath, "denyRead", this.defaultCwd);
    }
    if (policy === "prompt") {
      await this.assertSandboxPermission({ kind: "read", target: targetPath, meta });
    } else {
      this.recordAudit("read", targetPath, "allowed", "allowRead");
    }
  }

  async enforceWritePath(
    targetPath: string,
    checkRead: boolean,
    config: SandboxConfig,
    meta: ToolCallMeta,
  ): Promise<void> {
    if (checkRead && this.readPolicy(targetPath, config) === "deny") {
      this.recordAudit("read", targetPath, "denied", "denyRead");
      throw sandboxDenyError("read", targetPath, "denyRead", this.defaultCwd);
    }
    if (this.isReadOnlyFn()) {
      this.recordAudit("write", targetPath, "denied", "read-only mode");
      throw new ToolError({
        message: `Sandbox is in read-only mode (blocked write to "${targetPath}"). Use /sandbox-readonly to disable.`,
      });
    }

    const effectiveDenyWrite =
      config.filesystem?.denyMandatoryCwdFiles !== false
        ? [...(config.filesystem?.denyWrite ?? []), ...MANDATORY_SECURITY_DENY_WRITE]
        : (config.filesystem?.denyWrite ?? []);

    const writeDecision = decideWritePolicy(
      targetPath,
      this.effectiveAllowances(config).writePaths,
      effectiveDenyWrite,
      this.defaultCwd,
    );
    if (writeDecision === "deny") {
      this.recordAudit("write", targetPath, "denied", "denyWrite");
      throw sandboxDenyError("write", targetPath, "denyWrite", this.defaultCwd);
    }
    if (writeDecision === "prompt") {
      await this.assertSandboxPermission({ kind: "write", target: targetPath, meta });
    } else {
      this.recordAudit("write", targetPath, "allowed", "allowWrite");
    }
  }

  enforceDeniedDomains(command: string, config: SandboxConfig): string[] {
    const domains = extractDomainsFromCommand(command);
    const deniedDomains = config.network?.deniedDomains ?? [];
    for (const domain of domains) {
      if (domainIsAllowed(domain, deniedDomains)) {
        this.recordAudit("domain", domain, "denied", "deniedDomains");
        throw sandboxDenyError("network", domain, "deniedDomains", this.defaultCwd);
      }
    }
    return domains;
  }

  /**
   * Shared domain+port policy check used by webfetch, shell pre-checks, and the
   * OS sandbox askCallback so all three enforce identical allowedPorts,
   * deniedDomains, and effective allowedDomains rules.
   */
  evaluateDomainAccess(
    domain: string,
    port: number | undefined,
    config: SandboxConfig,
  ):
    | { decision: "allow"; target: string; detail: string }
    | { decision: "deny"; target: string; rule: "allowedPorts" | "deniedDomains"; detail: string }
    | { decision: "prompt"; target: string } {
    const ports = config.network?.allowedPorts ?? [];
    const target = port !== undefined ? `${domain}:${port}` : domain;
    if (ports.length > 0 && (port === undefined || !ports.includes(port))) {
      return {
        decision: "deny",
        target: `${domain}:${port ?? "unknown"}`,
        rule: "allowedPorts",
        detail: `port ${port ?? "unknown"} not in allowedPorts`,
      };
    }
    if (domainIsAllowed(domain, config.network?.deniedDomains ?? [])) {
      return {
        decision: "deny",
        target: domain,
        rule: "deniedDomains",
        detail: "deniedDomains",
      };
    }
    const effective = this.effectiveAllowances(config);
    if (domainIsAllowed(domain, effective.domains)) {
      return {
        decision: "allow",
        target,
        detail: ports.length > 0 ? "allowedPorts" : "allowedDomains",
      };
    }
    return { decision: "prompt", target: domain };
  }

  async enforceCommandDomains(
    command: string,
    config: SandboxConfig,
    meta: ToolCallMeta,
  ): Promise<void> {
    if (!this.isInitializedFn() || config.network?.disabled || !command) return;
    const ports = config.network?.allowedPorts ?? [];
    const domains = extractDomainsFromCommand(command);
    // Extract explicit/default ports from literal URLs when allowedPorts is active.
    const urlPorts = new Map<string, number>();
    if (ports.length > 0) {
      const urlMatches = command.match(/https?:\/\/[^\s'"()`;,]+/gi) ?? [];
      for (const rawUrl of urlMatches) {
        try {
          const parsed = new URL(rawUrl);
          const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
          const p = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
          if (host && Number.isInteger(p) && !urlPorts.has(host)) urlPorts.set(host, p);
        } catch {
          // Ignore malformed literal URLs.
        }
      }
    }
    for (const domain of domains) {
      const port = urlPorts.get(domain);
      const outcome = this.evaluateDomainAccess(domain, port, config);
      if (outcome.decision === "deny") {
        if (outcome.rule === "allowedPorts") {
          this.recordDeniedNetwork(outcome.target, outcome.detail);
        } else {
          this.recordAudit("domain", outcome.target, "denied", outcome.detail);
        }
        throw sandboxDenyError("network", outcome.target, outcome.rule, this.defaultCwd);
      }
      if (outcome.decision === "prompt") {
        await this.assertSandboxPermission({ kind: "domain", target: domain, meta });
      } else {
        this.recordAudit("domain", domain, "allowed", outcome.detail);
      }
    }
  }

  /** Policy for one already-parsed host (e.g. the URL of a `webfetch` call). */
  async enforceDomainAccess(
    domain: string,
    port: number | undefined,
    config: SandboxConfig,
    meta: ToolCallMeta,
  ): Promise<void> {
    if (!this.isInitializedFn() || config.network?.disabled || !domain) return;
    const outcome = this.evaluateDomainAccess(domain, port, config);
    if (outcome.decision === "deny") {
      if (outcome.rule === "allowedPorts") {
        this.recordDeniedNetwork(outcome.target, outcome.detail);
      } else {
        this.recordAudit("domain", outcome.target, "denied", outcome.detail);
      }
      throw sandboxDenyError("network", outcome.target, outcome.rule, this.defaultCwd);
    }
    if (outcome.decision === "prompt") {
      await this.assertSandboxPermission({ kind: "domain", target: domain, meta });
    } else {
      this.recordAudit("domain", outcome.target, "allowed", outcome.detail);
    }
  }

  getStatusSnapshot(sessionID?: string) {
    const config = this.getConfigFn();
    const effective = this.effectiveAllowances(config);
    return {
      enabled: this.isEnabledFn(),
      cwd: this.getSessionCwdFn(sessionID),
      projectRoot: this.defaultCwd,
      network: {
        disabled: config.network?.disabled ?? false,
        allowedDomains: effective.domains,
        deniedDomains: config.network?.deniedDomains ?? [],
      },
      filesystem: {
        disabled: config.filesystem?.disabled ?? false,
        allowRead: effective.readPaths,
        allowWrite: effective.writePaths,
        denyRead: config.filesystem?.denyRead ?? [],
        denyWrite: config.filesystem?.denyWrite ?? [],
      },
      sessionGrants: {
        domains: [...this.allowances.domains],
        readPaths: [...this.allowances.readPaths],
        writePaths: [...this.allowances.writePaths],
      },
    };
  }

  async requestAccess(input: {
    kind: PermissionKind;
    target: string;
    reason: string;
    meta: ToolCallMeta;
    signal?: AbortSignal;
  }) {
    if (!input.target.trim() || !input.reason.trim()) {
      throw new ToolError({ message: "Target and reason must not be empty." });
    }
    if (input.signal?.aborted) {
      throw new ToolError({ message: "Access request cancelled." });
    }

    const sessionCwd = this.getSessionCwdFn(input.meta.sessionID);
    const target =
      input.kind === "domain"
        ? input.target.trim().toLowerCase().replace(/\.+$/, "")
        : canonicalizePath(input.target, sessionCwd);
    const config = this.getConfigFn();
    const effective = this.effectiveAllowances(config);

    if (input.kind === "write" && this.isReadOnlyFn()) {
      this.recordAudit("write", target, "denied", "read-only mode");
      throw new ToolError({
        message: `Sandbox is in read-only mode (blocked write access request for "${target}"). Use /sandbox-readonly to disable.`,
      });
    }

    if (KIND_DESCRIPTORS[input.kind].isExplicitlyDenied(target, config, this.defaultCwd, effective)) {
      const rule =
        input.kind === "domain"
          ? "deniedDomains"
          : input.kind === "read"
            ? "denyRead"
            : "denyWrite";
      this.recordAudit(input.kind, target, "denied", rule);
      throw new ToolError({
        message: `Sandbox: ${input.kind} access to "${target}" is explicitly denied.`,
      });
    }

    const alreadyAllowed =
      (input.kind === "domain" && Boolean(config.network?.disabled)) ||
      this.isCurrentlyAllowed(input.kind, target, config);

    if (alreadyAllowed) {
      return {
        content: `Access already allowed: ${input.kind} ${JSON.stringify(target)}.`,
        metadata: { kind: input.kind, target, alreadyAllowed: true },
      };
    }

    const outcome = await this.assertSandboxPermission({
      kind: input.kind,
      target,
      meta: input.meta,
      reason: input.reason,
      persistOnceForSession: true,
    });

    if (outcome === "allowed") {
      return {
        content: `Access already allowed: ${input.kind} ${JSON.stringify(target)}.`,
        metadata: { kind: input.kind, target, alreadyAllowed: true },
      };
    }

    const scopeLabel = outcome === "always" ? (config.persistAlwaysTo ?? "session") : "session";
    return {
      content:
        `Access approved: ${input.kind} ${JSON.stringify(target)}.\n` +
        `Rule: ${JSON.stringify(target)}\nScope: ${scopeLabel}`,
      metadata: { kind: input.kind, target, rule: target, scope: scopeLabel },
    };
  }
}
