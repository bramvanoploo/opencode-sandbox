import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  allowsAllDomains,
  canonicalizePath,
  decideReadPolicy,
  decideWritePolicy,
  domainIsAllowed,
  extractDomainsFromCommand,
  extractPatchTargets,
  findMalformedGlobPatterns,
  matchesPattern,
} from "../src/policy.js";

test("extracts and deduplicates literal HTTP domains", () => {
  assert.deepEqual(
    extractDomainsFromCommand("curl https://api.example.com/a http://api.example.com/b"),
    ["api.example.com"],
  );
});

test("extracts short, IP, userinfo and mixed-case hosts; skips expansions and single labels", () => {
  assert.deepEqual(
    extractDomainsFromCommand(
      'curl https://x.com/a "https://1.2.3.4:8080/b" https://user:pw@Git.Example.ORG/c HTTPS://y.io.',
    ),
    ["x.com", "1.2.3.4", "git.example.org", "y.io"],
  );
  assert.deepEqual(
    extractDomainsFromCommand(
      "curl https://$HOST/a https://${HOST}/b https://a$B.com http://localhost:3000 http://[::1]/c",
    ),
    [],
  );
  assert.deepEqual(
    extractDomainsFromCommand(
      "curl https://a.com, https://b.com; (curl https://c.com)&& curl https://d.com|x",
    ),
    ["a.com", "b.com", "c.com", "d.com"],
  );
});

test("matches exact, wildcard, and all-domain policies", () => {
  assert.equal(domainIsAllowed("github.com", ["github.com"]), true);
  assert.equal(domainIsAllowed("api.github.com", ["*.github.com"]), true);
  assert.equal(domainIsAllowed("notgithub.com", ["*.github.com"]), false);
  assert.equal(domainIsAllowed("somea.example.org", ["someA.example.org"]), true);
  assert.equal(domainIsAllowed("API.GitHub.com", ["*.github.com"]), true);
  assert.equal(domainIsAllowed("github.com", ["*.GitHub.com"]), true);
  assert.equal(allowsAllDomains(["*"]), true);
});

test("decides write policy from deny and allow lists", () => {
  assert.equal(decideWritePolicy("/tmp/file", ["/tmp"], ["/tmp/file"]), "deny");
  assert.equal(decideWritePolicy("/tmp/file", ["/tmp"], []), "allow");
  assert.equal(decideWritePolicy("/tmp/file", ["/var"], []), "prompt");
  assert.equal(decideWritePolicy("/tmp/file", [], []), "prompt");
});

test("path patterns support directory prefixes and globs", () => {
  const root = canonicalizePath(mkdtempSync(join(tmpdir(), "opencode-sandbox-policy-")));
  try {
    assert.equal(matchesPattern(join(root, "nested", "file.txt"), [root]), true);
    assert.equal(matchesPattern(join(root, "file.pem"), [join(root, "*.pem")]), true);
    assert.equal(matchesPattern(join(root, "file.txt"), [join(root, "*.pem")]), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("glob patterns match like the sandbox runtime", () => {
  const root = canonicalizePath(mkdtempSync(join(tmpdir(), "opencode-sandbox-glob-")));
  try {
    const matches = (path: string, pattern: string) =>
      matchesPattern(join(root, path), [pattern], root);

    assert.equal(matches("top.pem", "*.pem"), true);
    assert.equal(matches("deep/nested/prod.pem", "*.pem"), true);
    assert.equal(matches(".env.local", ".env.*"), true);
    assert.equal(matches("config/.env.production", ".env.*"), true);
    assert.equal(matches("top.pem.txt", "*.pem"), false);

    assert.equal(matches("secrets/a.json", "secrets/*.json"), true);
    assert.equal(matches("secrets/nested/a.json", "secrets/*.json"), false);
    assert.equal(matches("other/secrets/a.json", "secrets/*.json"), false);
    assert.equal(matches("secrets/nested/a.json", "secrets/**/*.json"), true);
    assert.equal(matches("secrets/nested/a.json", "secrets/**"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("glob patterns match when the cwd is reached through a symlink", () => {
  const real = canonicalizePath(mkdtempSync(join(tmpdir(), "opencode-sandbox-glob-real-")));
  const linkParent = canonicalizePath(mkdtempSync(join(tmpdir(), "opencode-sandbox-glob-link-")));
  const link = join(linkParent, "p");
  try {
    symlinkSync(real, link);
    mkdirSync(join(real, "deep"));

    for (const path of [join(link, "top.pem"), join(link, "deep", "prod.pem")]) {
      assert.equal(matchesPattern(path, ["*.pem"], link), true, path);
      assert.equal(matchesPattern(path, [join(link, "**/*.pem")], link), true, path);
    }
  } finally {
    rmSync(real, { recursive: true, force: true });
    rmSync(linkParent, { recursive: true, force: true });
  }
});

test("relative paths resolve against baseCwd, not process.cwd()", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-basecwd-"));
  try {
    const project = canonicalizePath(root);

    assert.equal(canonicalizePath(".", project), project);
    assert.equal(canonicalizePath("sub/file", project), join(project, "sub", "file"));

    assert.equal(matchesPattern(join(project, "f.txt"), ["."], project), true);
    assert.equal(matchesPattern("f.txt", ["."], project), true);
    assert.equal(matchesPattern("f.txt", ["other"], project), false);

    assert.equal(decideWritePolicy("f.txt", ["."], [], project), "allow");
    assert.equal(decideWritePolicy("f.txt", [], [], project), "prompt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("canonicalizes symlinks and nonexistent descendants", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-canonical-"));
  try {
    const real = join(root, "real");
    const link = join(root, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    assert.equal(
      canonicalizePath(join(link, "new", "file")),
      join(canonicalizePath(real), "new", "file"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("read policy: the most specific matching rule wins, allowRead wins a tie", () => {
  const root = canonicalizePath(mkdtempSync(join(tmpdir(), "opencode-sandbox-read-policy-")));
  const project = join(root, "project");
  mkdirSync(project);
  try {
    const decide = (path: string, allowRead: string[], denyRead: string[]) =>
      decideReadPolicy(join(project, path), allowRead, denyRead, project);

    assert.equal(decide(".env", ["."], [".env"]), "deny");
    assert.equal(decide("secret-dir/x.txt", ["."], ["secret-dir"]), "deny");
    assert.equal(decide("nested/a.pem", ["."], ["*.pem"]), "deny");
    assert.equal(decide(".env.local", ["."], [".env.*"]), "deny");
    assert.equal(decide("normal.txt", ["."], [".env", "*.pem", "secret-dir"]), "allow");

    assert.equal(decide("src/a.ts", ["."], [root]), "allow");
    assert.equal(
      decide("secret-dir/public/a.txt", [".", "secret-dir/public"], ["secret-dir"]),
      "allow",
    );
    assert.equal(decide("secret-dir/x.txt", [".", "secret-dir/public"], ["secret-dir"]), "deny");
    assert.equal(decide(".env", [".", ".env"], [".env"]), "allow");
    assert.equal(decide("a.pem", [".", "*.pem"], ["*.pem"]), "allow");

    assert.equal(decideReadPolicy(join(root, "other.txt"), [project], [root], project), "prompt");
    assert.equal(decideReadPolicy(join(root, "other.txt"), [project], [], project), "prompt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("extractPatchTargets parses OpenCode patch operations", () => {
  const patchText = [
    "*** Begin Patch",
    "*** Add File: src/new.ts",
    "+hello",
    "*** Update File: src/existing.ts",
    "*** Move to: src/renamed.ts",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "*** Delete File: src/old.ts",
    "*** End Patch",
  ].join("\n");

  assert.deepEqual(extractPatchTargets(patchText), [
    { path: "src/new.ts", needsRead: false },
    { path: "src/existing.ts", needsRead: true },
    { path: "src/renamed.ts", needsRead: false },
    { path: "src/old.ts", needsRead: false },
  ]);
});

test("globToRegExp handles malformed character ranges and cache eviction cleanly", () => {
  assert.equal(matchesPattern("/proj/file.txt", ["/proj/[z-a]*.txt"], "/proj"), false);

  for (let i = 0; i < 520; i++) {
    assert.equal(matchesPattern(`/proj/file-${i}.ts`, [`/proj/file-${i}.*`], "/proj"), true);
  }
});

test("findMalformedGlobPatterns flags only the patterns that fail to compile", () => {
  assert.deepEqual(
    findMalformedGlobPatterns(["/proj/[z-a]*.txt", "/proj/ok/*.ts", "secrets/literal"], "/proj"),
    ["/proj/[z-a]*.txt"],
  );
  // Patterns without a glob star are literal paths, never "malformed".
  assert.deepEqual(findMalformedGlobPatterns(["secrets/[z-a]"], "/proj"), []);
});

test("domainIsAllowed normalizes trailing-dot FQDNs and rejects empty wildcards", () => {
  assert.equal(domainIsAllowed("evil.com.", ["evil.com"]), true);
  assert.equal(domainIsAllowed("sub.evil.com.", ["*.evil.com"]), true);
  assert.equal(domainIsAllowed("anything.com", ["*."]), false);
});

test("compileGlob rejects pathological recursive wildcards (ReDoS protection)", () => {
  const pathological = Array.from({ length: 10 }, (_, i) => `**/d${i}`).join("/") + "/file.txt";
  assert.deepEqual(findMalformedGlobPatterns([pathological], "/proj"), [pathological]);
  assert.equal(matchesPattern("/proj/d0/d1/file.txt", [pathological], "/proj"), false);

  const tooLong = `/proj/${"a".repeat(520)}/*.txt`;
  assert.deepEqual(findMalformedGlobPatterns([tooLong], "/proj"), [tooLong]);
  assert.equal(matchesPattern(`/proj/${"a".repeat(520)}/x.txt`, [tooLong], "/proj"), false);
});

test("symlinked subdirectory inside project does not bypass glob denyWrite or denyRead", (t) => {
  const root = mkdtempSync(join(tmpdir(), "opencode-sandbox-symlink-glob-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const outside = join(root, "outside");
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(outside, "key.pem"), "SECRET");
  symlinkSync(outside, join(project, "sub"));

  assert.equal(decideWritePolicy(join(project, "sub/key.pem"), ["."], ["*.pem"], project), "deny");
  assert.equal(
    decideReadPolicy(join(project, "sub/key.pem"), [".", outside], ["*.pem"], project),
    "deny",
  );
});
