import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";

export function decideWritePolicy(
  path: string,
  allowWrite: string[],
  denyWrite: string[],
  baseCwd: string = process.cwd(),
): "allow" | "deny" | "prompt" {
  if (matchesPattern(path, denyWrite, baseCwd)) return "deny";
  if (allowWrite.length === 0 || !matchesPattern(path, allowWrite, baseCwd)) return "prompt";
  return "allow";
}

export function hasGlobMeta(pattern: string): boolean {
  return /[*?[\]]/.test(pattern);
}

/**
 * Read access follows the same precedence as the OS sandbox: the most specific
 * matching rule wins, and allowRead wins a tie. A denyRead entry inside an
 * allowed area (`.env` under `.`) is a hard deny; a broad one (`/Users`) only
 * means "not allowed", so paths outside every allow list are still prompted.
 */
export function decideReadPolicy(
  path: string,
  allowRead: string[],
  denyRead: string[],
  baseCwd: string = process.cwd(),
): "allow" | "deny" | "prompt" {
  const lexicalPath = expandPath(path, baseCwd);
  const canonicalPath = canonicalizePath(path, baseCwd);
  const maxSpecificity = (patterns: string[]) => {
    let best = -1;
    for (const pattern of patterns) {
      const spec = matchSpecificity(lexicalPath, canonicalPath, pattern, baseCwd);
      if (spec > best) best = spec;
    }
    return best;
  };
  const allow = maxSpecificity(allowRead);
  if (allow < 0) return "prompt";
  return maxSpecificity(denyRead) > allow ? "deny" : "allow";
}

/** Depth of a pattern's fixed part; a glob ranks above its own base directory. */
function globSpecificity(resolvedGlobs: string[]): number {
  const depth = (p: string) => p.split("/").filter(Boolean).length;
  const segments = resolvedGlobs.at(-1)!.split("/");
  const firstGlob = segments.findIndex((segment) => segment.includes("*"));
  const base = firstGlob >= 0 ? segments.slice(0, firstGlob) : segments;
  return 2 * depth(base.join("/")) + 1;
}

/**
 * Extract hosts from literal http(s) URLs in a command, skipping userinfo
 * (`user:pass@`) and lowercasing. Hosts built from shell expansions
 * (`https://$HOST/`), single-label names (`localhost`) and IPv6 literals are
 * skipped; the OS sandbox proxy still enforces whatever is connected to.
 */
export function extractDomainsFromCommand(command: string): string[] {
  const urlRegex = /https?:\/\/(?:[^\s/?#@]*@)?([a-z0-9.-]+)(?![\w$%{.-])/gi;
  const domains = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(command)) !== null) {
    const host = match[1]!.toLowerCase().replace(/\.+$/, "");
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) domains.add(host);
  }
  return [...domains];
}

function domainMatchesPattern(domain: string, pattern: string): boolean {
  const host = domain.trim().toLowerCase().replace(/\.+$/, "");
  const rawRule = pattern.trim().toLowerCase();
  if (!host || !rawRule) return false;
  if (rawRule === "*") return true;
  if (rawRule.startsWith("*.")) {
    const base = rawRule.slice(2).replace(/\.+$/, "");
    if (!base) return false;
    return host === base || host.endsWith("." + base);
  }
  return host === rawRule.replace(/\.+$/, "");
}

export function allowsAllDomains(allowedDomains: string[] | undefined): boolean {
  return allowedDomains?.includes("*") ?? false;
}

export function domainIsAllowed(domain: string, allowedDomains: string[]): boolean {
  return allowedDomains.some((pattern) => domainMatchesPattern(domain, pattern));
}

export function expandPath(filePath: string, baseCwd: string = process.cwd()): string {
  return resolve(baseCwd, filePath.replace(/^~(?=$|\/)/, homedir()));
}

export function canonicalizePath(filePath: string, baseCwd: string = process.cwd()): string {
  const absolutePath = expandPath(filePath, baseCwd);
  try {
    return realpathSync.native(absolutePath);
  } catch {
    const tail: string[] = [];
    let probe = absolutePath;
    while (!existsSync(probe)) {
      const parent = dirname(probe);
      if (parent === probe) return absolutePath;
      tail.unshift(basename(probe));
      probe = parent;
    }
    try {
      return resolve(realpathSync.native(probe), ...tail);
    } catch {
      return absolutePath;
    }
  }
}

export function resolveGlobPattern(pattern: string, baseCwd: string = process.cwd()): string[] {
  const absolute = expandPath(pattern.includes("/") ? pattern : `**/${pattern}`, baseCwd);
  const segments = absolute.split("/");
  const firstGlob = segments.findIndex((segment) => segment.includes("*"));
  const prefix = (firstGlob >= 0 ? segments.slice(0, firstGlob) : segments).join("/") || "/";
  const canonicalPrefix = canonicalizePath(prefix, baseCwd);
  const canonical =
    firstGlob >= 0
      ? [canonicalPrefix.replace(/\/$/, ""), ...segments.slice(firstGlob)].join("/")
      : canonicalPrefix;
  return canonical === absolute ? [absolute] : [absolute, canonical];
}

const GLOB_REGEX: Record<string, string> = {
  "**/": "(.*/)?",
  "**": ".*",
  "*": "[^/]*",
  "?": "[^/]",
};

const MAX_GLOB_LENGTH = 512;
const MAX_RECURSIVE_WILDCARDS = 8;
const MAX_GLOB_CACHE = 512;
const globRegexCache = new Map<string, RegExp>();

function compileGlob(glob: string): RegExp {
  if (glob.length > MAX_GLOB_LENGTH) {
    throw new Error("Glob pattern too long");
  }
  const normalized = glob.replace(/(\*\*\/)+/g, "**/").replace(/\*{3,}/g, "**");
  if ((normalized.match(/\*\*/g)?.length ?? 0) > MAX_RECURSIVE_WILDCARDS) {
    throw new Error("Too many recursive wildcards");
  }
  const source = normalized
    .replace(/[.^$+{}()|\\]/g, "\\$&")
    .replace(/\[([^\]]*?)$/g, "\\[$1")
    .replace(/\*\*\/|\*\*|\*|\?/g, (token) => GLOB_REGEX[token]!);
  return new RegExp(`^${source}$`);
}

/** Mirrors the sandbox runtime's globToRegex: `*` stays within a segment, `**` crosses them. */
function globToRegExp(glob: string): RegExp {
  const cached = globRegexCache.get(glob);
  if (cached) return cached;

  let regex: RegExp;
  try {
    regex = compileGlob(glob);
  } catch {
    // Malformed character range (e.g. `[z-a]`): never crash on user config typos.
    regex = /$^/;
  }

  if (globRegexCache.size >= MAX_GLOB_CACHE) {
    globRegexCache.clear();
  }
  globRegexCache.set(glob, regex);
  return regex;
}

/**
 * Globs that fail to compile silently degrade to never-match, so a typo'd
 * deny rule would quietly grant nothing. Validate at enable time to surface
 * them. Patterns without `*` are literal paths and always compile.
 */
export function findMalformedGlobPatterns(patterns: string[], baseCwd: string): string[] {
  const malformed: string[] = [];
  for (const raw of patterns) {
    if (!raw.includes("*")) continue;
    const compiles = resolveGlobPattern(raw, baseCwd).every((glob) => {
      try {
        compileGlob(glob);
        return true;
      } catch {
        return false;
      }
    });
    if (!compiles) malformed.push(raw);
  }
  return [...new Set(malformed)];
}

/** Returns pattern specificity (>= 0) if it matches, or -1 if it does not. */
function matchSpecificity(
  lexicalPath: string,
  canonicalPath: string,
  pattern: string,
  baseCwd: string,
): number {
  if (pattern.includes("*")) {
    const globs = resolveGlobPattern(pattern, baseCwd);
    const matches = globs.some((glob) => {
      const re = globToRegExp(glob);
      return re.test(canonicalPath) || re.test(lexicalPath);
    });
    return matches ? globSpecificity(globs) : -1;
  }
  const absolutePattern = canonicalizePath(pattern, baseCwd);
  const separator = absolutePattern.endsWith("/") ? "" : "/";
  const matches =
    canonicalPath === absolutePattern || canonicalPath.startsWith(absolutePattern + separator);
  return matches ? 2 * absolutePattern.split("/").filter(Boolean).length : -1;
}

export function matchesPattern(
  filePath: string,
  patterns: string[],
  baseCwd: string = process.cwd(),
): boolean {
  const lexicalPath = expandPath(filePath, baseCwd);
  const canonicalPath = canonicalizePath(filePath, baseCwd);
  return patterns.some(
    (pattern) => matchSpecificity(lexicalPath, canonicalPath, pattern, baseCwd) >= 0,
  );
}

export interface PatchTarget {
  path: string;
  needsRead: boolean;
}

/**
 * Extract target file paths from OpenCode's `patch` tool `patchText` format
 * (`*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:`).
 */
export function extractPatchTargets(patchText: string): PatchTarget[] {
  const targets: PatchTarget[] = [];
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith("*** Add File: ")) {
      const p = line.slice("*** Add File: ".length).trim();
      if (p) targets.push({ path: p, needsRead: false });
    } else if (line.startsWith("*** Update File: ")) {
      const p = line.slice("*** Update File: ".length).trim();
      if (p) targets.push({ path: p, needsRead: true });
    } else if (line.startsWith("*** Delete File: ")) {
      const p = line.slice("*** Delete File: ".length).trim();
      if (p) targets.push({ path: p, needsRead: false });
    } else if (line.startsWith("*** Move to: ")) {
      const p = line.slice("*** Move to: ".length).trim();
      if (p) targets.push({ path: p, needsRead: false });
    }
  }
  return targets;
}
