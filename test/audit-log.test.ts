import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AuditLog } from "../src/audit-log.js";
import { redactShellSecrets } from "../src/permissions.js";

test("AuditLog buffers async writes, reloads history, rotates on maxLogBytes, and clears cleanly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-sandbox-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const logPath = join(dir, "sandbox-audit.jsonl");
  const log = new AuditLog({
    logPath,
    maxMemoryEntries: 5,
    maxLogBytes: 350,
    flushDelayMs: 5,
  });

  for (let i = 0; i < 6; i++) {
    log.record(
      i % 2 === 0 ? "read" : "shell",
      `/tmp/file-${i}`,
      i % 3 === 0 ? "denied" : "allowed",
      `detail-${i}`,
    );
  }
  await log.flush();

  for (let i = 6; i < 12; i++) {
    log.record(
      i % 2 === 0 ? "read" : "shell",
      `/tmp/file-${i}`,
      i % 3 === 0 ? "denied" : "allowed",
      `detail-${i}`,
    );
  }

  // In-memory ring buffer stays bounded to maxMemoryEntries.
  const entries = log.getEntries();
  assert.equal(entries.length, 5);
  assert.equal(entries[0]!.target, "/tmp/file-7");
  assert.equal(entries[4]!.target, "/tmp/file-11");

  await log.flush();
  assert.equal(existsSync(logPath), true);
  assert.equal(existsSync(`${logPath}.1`), true);
  assert.ok(statSync(logPath).size <= 700);
  assert.ok(statSync(`${logPath}.1`).size <= 700);

  // Malformed lines in log file are ignored when a new instance loads history.
  writeFileSync(logPath, `${readFileSync(logPath, "utf8")}{not-json\n`);
  const reloaded = new AuditLog({ logPath, maxMemoryEntries: 5 });
  assert.equal(reloaded.getEntries().length, 5);

  await log.clear();
  assert.equal(log.getEntries().length, 0);
  assert.equal(existsSync(logPath), false);
  assert.equal(existsSync(`${logPath}.1`), false);
});

test("AuditLog enforces 0o600 permissions, refuses symlinks, and redacts shell secrets", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-sandbox-audit-hardening-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const logPath = join(dir, "audit.jsonl");
  const log = new AuditLog({ logPath, flushDelayMs: 5 });
  log.record("shell", "echo ok", "allowed");
  await log.flush();
  if (process.platform !== "win32") {
    assert.equal(statSync(logPath).mode & 0o777, 0o600);
  }

  // Symlink safety: AuditLog refuses to follow a symlink at logPath.
  const targetFile = join(dir, "real-target.txt");
  writeFileSync(targetFile, "untouched\n");
  const linkPath = join(dir, "sym-audit.jsonl");
  symlinkSync(targetFile, linkPath);
  const symLog = new AuditLog({ logPath: linkPath, flushDelayMs: 5 });
  symLog.record("read", "/etc/passwd", "denied");
  await symLog.flush();
  assert.equal(readFileSync(targetFile, "utf8"), "untouched\n");

  const redacted = redactShellSecrets(
    'curl -H "Authorization: Bearer secret-jwt-123" https://user:pass123@example.com/api API_KEY="sk-live-999" TOKEN=abc123',
  );
  assert.equal(redacted.includes("pass123"), false);
  assert.equal(redacted.includes("secret-jwt-123"), false);
  assert.equal(redacted.includes("sk-live-999"), false);
  assert.equal(redacted.includes("abc123"), false);
  assert.ok(redacted.includes("https://user:***@example.com"));
  assert.ok(redacted.includes("Authorization: Bearer ***"));
  assert.ok(redacted.includes("API_KEY=***"));
});

test("AuditLog handles timer-based flush, existing log size tracking, and disk I/O errors gracefully", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-sandbox-audit-edge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Existing log file on disk: currentBytes initializes from lstat.size on first flush.
  const existingPath = join(dir, "existing.jsonl");
  writeFileSync(existingPath, `${JSON.stringify({ timestamp: 1, kind: "read", target: "/a", action: "allowed" })}\n`);
  const timerLog = new AuditLog({ logPath: existingPath, flushDelayMs: 5 });
  timerLog.record("read", "/b", "allowed");
  // Let scheduleFlush timer fire naturally without calling flush() manually.
  await new Promise((r) => setTimeout(r, 40));
  await timerLog.flush();
  const content = readFileSync(existingPath, "utf8");
  assert.ok(content.includes('"/a"'));
  assert.ok(content.includes('"/b"'));

  // Unreadable logPath (a directory) is ignored on startup and never throws on flush.
  const dirAsLog = join(dir, "dir-as-log");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dirAsLog);
  const badLog = new AuditLog({ logPath: dirAsLog, flushDelayMs: 5 });
  assert.deepEqual(badLog.getEntries(), []);
  badLog.record("shell", "echo fail", "allowed");
  await badLog.flush();
  assert.equal(badLog.getEntries().length, 1);
});
