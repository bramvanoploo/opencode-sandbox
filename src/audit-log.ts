import { existsSync, readFileSync } from "node:fs";
import { appendFile, lstat, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

export type AuditKind = "read" | "write" | "domain" | "shell";
export type AuditAction = "allowed" | "denied" | "once" | "always" | "rejected";

export interface AuditEntry {
  timestamp: number;
  kind: AuditKind;
  target: string;
  action: AuditAction;
  detail?: string;
}

export interface AuditLogOptions {
  logPath?: string;
  maxMemoryEntries?: number;
  maxLogBytes?: number;
  flushDelayMs?: number;
}

const DEFAULT_MAX_MEMORY_ENTRIES = 200;
const DEFAULT_MAX_LOG_BYTES = 256 * 1024;
const DEFAULT_FLUSH_DELAY_MS = 250;
const MAX_PENDING_LINES = 1000;
const MAX_FIELD_LENGTH = 512;

function truncateField(value: string): string {
  return value.length > MAX_FIELD_LENGTH ? `${value.slice(0, MAX_FIELD_LENGTH - 3)}...` : value;
}

function isValidEntry(value: unknown): value is AuditEntry {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const validKind =
    v.kind === "read" || v.kind === "write" || v.kind === "domain" || v.kind === "shell";
  const validAction =
    v.action === "allowed" ||
    v.action === "denied" ||
    v.action === "once" ||
    v.action === "always" ||
    v.action === "rejected";
  return typeof v.timestamp === "number" && validKind && typeof v.target === "string" && validAction;
}

export class AuditLog {
  private readonly logPath?: string;
  private readonly backupPath?: string;
  private readonly maxMemoryEntries: number;
  private readonly maxLogBytes: number;
  private readonly flushDelayMs: number;

  private entries: AuditEntry[] = [];
  private loaded = false;
  private pendingLines: string[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushChain: Promise<void> = Promise.resolve();
  private currentBytes = -1;
  private dirReady = false;

  constructor(options: AuditLogOptions = {}) {
    this.logPath = options.logPath;
    this.backupPath = options.logPath ? `${options.logPath}.1` : undefined;
    this.maxMemoryEntries = options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES;
    this.maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
  }

  getLogPath(): string | undefined {
    return this.logPath;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.logPath) return;

    const loadedEntries: AuditEntry[] = [];
    for (const file of [this.backupPath, this.logPath]) {
      if (!file || !existsSync(file)) continue;
      try {
        const raw = readFileSync(file, "utf8");
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (isValidEntry(parsed)) loadedEntries.push(parsed);
          } catch {
            // Skip malformed/partial line
          }
        }
      } catch {
        // Ignore unreadable log files on startup
      }
    }

    if (loadedEntries.length > 0) {
      const combined = [...loadedEntries, ...this.entries];
      this.entries =
        combined.length > this.maxMemoryEntries
          ? combined.slice(-this.maxMemoryEntries)
          : combined;
    }
  }

  record(kind: AuditKind, target: string, action: AuditAction, detail?: string): void {
    this.ensureLoaded();
    const safeTarget = truncateField(target);
    const safeDetail = detail ? truncateField(detail) : undefined;
    const entry: AuditEntry = {
      timestamp: Date.now(),
      kind,
      target: safeTarget,
      action,
      ...(safeDetail ? { detail: safeDetail } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxMemoryEntries * 2) {
      this.entries = this.entries.slice(-this.maxMemoryEntries);
    }

    if (!this.logPath) return;
    if (this.pendingLines.length < MAX_PENDING_LINES) {
      this.pendingLines.push(`${JSON.stringify(entry)}\n`);
    }
    this.scheduleFlush();
  }

  getEntries(): AuditEntry[] {
    this.ensureLoaded();
    const slice =
      this.entries.length > this.maxMemoryEntries
        ? this.entries.slice(-this.maxMemoryEntries)
        : this.entries;
    return [...slice];
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, this.flushDelayMs);
    this.flushTimer.unref();
  }

  flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushChain = this.flushChain.then(() => this.writePending());
    return this.flushChain;
  }

  private async writePending(): Promise<void> {
    if (!this.logPath || this.pendingLines.length === 0) return;
    const chunk = this.pendingLines.join("");
    this.pendingLines = [];

    try {
      if (!this.dirReady) {
        await mkdir(dirname(this.logPath), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }

      const logLstat = await lstat(this.logPath).catch(() => undefined);
      if (logLstat?.isSymbolicLink()) return;

      if (this.currentBytes < 0) {
        if (logLstat) {
          this.currentBytes = logLstat.size;
        } else {
          try {
            const info = await stat(this.logPath);
            this.currentBytes = info.size;
          } catch {
            this.currentBytes = 0;
          }
        }
      }

      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (
        this.currentBytes > 0 &&
        this.currentBytes + chunkBytes > this.maxLogBytes &&
        this.backupPath
      ) {
        const backupLstat = await lstat(this.backupPath).catch(() => undefined);
        if (backupLstat?.isSymbolicLink()) {
          await unlink(this.backupPath).catch(() => {});
        }
        await rename(this.logPath, this.backupPath).catch(() => {});
        this.currentBytes = 0;
      }

      await appendFile(this.logPath, chunk, { encoding: "utf8", mode: 0o600 });
      this.currentBytes += chunkBytes;
    } catch {
      // Never break sandboxed tool execution if disk logging fails
    }
  }

  async clear(): Promise<void> {
    this.loaded = true;
    this.entries = [];
    this.pendingLines = [];
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushChain = this.flushChain.then(async () => {
      this.currentBytes = 0;
      for (const file of [this.logPath, this.backupPath]) {
        if (!file) continue;
        await unlink(file).catch(() => {});
      }
    });
    await this.flushChain;
  }
}
