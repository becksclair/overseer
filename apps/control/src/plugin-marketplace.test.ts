import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import {
  fetchMarketplaceCatalog,
  installFromMarketplace,
  installFullPluginPackage,
  isSafeHttpsArchiveUrl,
  parseGitHubRepoUrl,
  resolveGitHubToken,
  uninstallFullPluginPackage,
} from "./plugin-marketplace.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  OverseerMcpOAuthProvider,
  readPortableMcpSignIn,
  renewExpiredSignIn,
} from "./portable-mcp-oauth.ts";

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-marketplace-"));
  const pluginsRoot = join(dir, "plugins");
  const stateDirectory = join(dir, "plugin-state");
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  return {
    dir,
    pluginsRoot,
    stateDirectory,
    ledger,
    grants,
    [Symbol.dispose]() {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function samplePluginFiles(
  name = "sample-connector",
  mcpUrl = "https://connector.example.test/mcp",
) {
  return {
    "plugin.json": JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name,
      version: "1.2.3",
      description: "Sample connector plugin",
      extensions: {
        "com.openai": {
          interface: {
            displayName: "Sample Connector",
            shortDescription: "Controls sample gear",
            category: "Media",
          },
        },
      },
    }),
    "mcp.json": JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        sample: {
          type: "streamable-http",
          url: mcpUrl,
          extensions: {
            "com.openai": {
              auth: {
                type: "oauth",
                client: { mode: "dcr" },
                baseScopes: ["sample.read"],
                defaultScopes: ["sample.read", "sample.write"],
              },
            },
          },
        },
      },
    }),
    "skills/sample-skill/SKILL.md":
      "---\nname: sample-skill\ndescription: Use for sample commands.\n---\nAlways check status first.\n",
    "skills/sample-skill/references/guide.md": "# Guide\nReference details.\n",
  };
}

test("installs full plugin from local directory, skips disallowed files/symlinks, and uninstalls cleanly", async () => {
  using env = makeTempEnv();
  const srcDir = join(env.dir, "src-plugin");
  mkdirSync(join(srcDir, "skills/sample-skill/references"), { recursive: true });
  for (const [rel, content] of Object.entries(samplePluginFiles())) {
    writeFileSync(join(srcDir, rel), content);
  }
  writeFileSync(join(srcDir, ".env"), "SECRET=should-not-be-copied");
  writeFileSync(join(env.dir, "outside.txt"), "secret");
  symlinkSync(
    join(env.dir, "outside.txt"),
    join(srcDir, "skills/sample-skill/references/escape.md"),
  );

  const installed = await installFullPluginPackage(srcDir, {
    pluginsRoot: env.pluginsRoot,
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
    permissionTier: "allow_low_risk",
  });

  expect(installed.plugin).toBe("sample-connector");
  expect(installed.displayName).toBe("Sample Connector");
  expect(installed.mcpServers).toEqual(["sample"]);
  expect(installed.skills).toEqual(["sample-skill"]);
  expect(installed.enabled).toBe(true);
  expect(existsSync(join(installed.destination, ".env"))).toBe(false);
  expect(existsSync(join(installed.destination, "skills/sample-skill/references/escape.md"))).toBe(
    false,
  );
  expect(env.grants.get({ plugin: "sample-connector", server: "sample" })).not.toBeNull();

  // Replacing with an invalid archive preserves the existing installation.
  const brokenDir = join(env.dir, "broken-plugin");
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(brokenDir, "plugin.json"), "{invalid-json");
  await expect(
    installFullPluginPackage(brokenDir, {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      replace: true,
    }),
  ).rejects.toThrow("No valid plugin manifest");
  expect(existsSync(join(installed.destination, "plugin.json"))).toBe(true);

  const removed = await uninstallFullPluginPackage("sample-connector", {
    pluginsRoot: env.pluginsRoot,
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
  });
  expect(removed).toEqual({ removed: true });
  expect(existsSync(installed.destination)).toBe(false);
  expect(env.grants.get({ plugin: "sample-connector", server: "sample" })).toBeNull();
  expect(env.ledger.plugins.getInstallation("sample-connector")).toBeUndefined();
});

test("finds gh from a Finder-launched PATH, keeps proxy settings, and retries after an unauthenticated lookup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-gh-"));
  const binDir = join(dir, ".local/bin");
  mkdirSync(binDir, { recursive: true });
  const counterPath = join(dir, "calls");
  writeFileSync(
    join(binDir, "gh"),
    `#!/bin/sh\n[ "\${HTTPS_PROXY:-}" = "http://proxy.example.test" ] || exit 2\ncount=0\n[ -f "${counterPath}" ] && IFS= read -r count < "${counterPath}"\ncount=$((count + 1))\nprintf '%s' "$count" > "${counterPath}"\n[ "$count" -ge 2 ] || exit 1\nprintf '%s' "ghs_test_token"\n`,
    { mode: 0o755 },
  );
  const saved = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    OVERSEER_GITHUB_TOKEN: process.env.OVERSEER_GITHUB_TOKEN,
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  };
  process.env.HOME = dir;
  process.env.PATH = join(dir, "empty-bin");
  process.env.HTTPS_PROXY = "http://proxy.example.test";
  delete process.env.OVERSEER_GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  try {
    expect(await resolveGitHubToken(undefined, true)).toBeUndefined();
    expect(await resolveGitHubToken(undefined, true)).toBe("ghs_test_token");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installs from .tar.gz archive with top-level wrapper directory and verifies SHA-256", async () => {
  using env = makeTempEnv();
  const wrapped: Record<string, string> = {};
  for (const [rel, content] of Object.entries(samplePluginFiles("wrapped-plugin"))) {
    wrapped[`wrapped-plugin-v1.0.0/${rel}`] = content;
  }
  const tarBytes = await new Bun.Archive(wrapped, { compress: "gzip" }).bytes();
  const tarPath = join(env.dir, "wrapped.tar.gz");
  writeFileSync(tarPath, tarBytes);
  const digest = createHash("sha256").update(tarBytes).digest("hex");

  await expect(
    installFullPluginPackage(tarPath, {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      expectedSha256: "0".repeat(64),
    }),
  ).rejects.toThrow("SHA-256 digest mismatch");

  const result = await installFullPluginPackage(tarPath, {
    pluginsRoot: env.pluginsRoot,
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
    expectedSha256: digest,
  });
  expect(result.plugin).toBe("wrapped-plugin");
  expect(result.skills).toEqual(["sample-skill"]);
});

test("installs from mock GitHub marketplace with local subdir, github repo, and archive sources", async () => {
  using env = makeTempEnv();

  const repoArchiveBytes = await new Bun.Archive(
    {
      "heliasar-marketplace-main/plugins/local-one/plugin.json":
        samplePluginFiles("local-one")["plugin.json"],
      "heliasar-marketplace-main/plugins/local-one/mcp.json":
        samplePluginFiles("local-one")["mcp.json"],
      "heliasar-marketplace-main/plugins/local-one/skills/sample-skill/SKILL.md":
        samplePluginFiles("local-one")["skills/sample-skill/SKILL.md"],
    },
    { compress: "gzip" },
  ).bytes();

  const ghSubdirArchiveBytes = await new Bun.Archive(
    {
      "external-repo-main/sub/gh-one/plugin.json": samplePluginFiles("gh-one")["plugin.json"],
      "external-repo-main/sub/gh-one/mcp.json": samplePluginFiles("gh-one")["mcp.json"],
    },
    { compress: "gzip" },
  ).bytes();

  const catalogJson = {
    name: "heliasar",
    interface: { displayName: "Heliasar" },
    plugins: [
      {
        name: "local-one",
        source: { source: "local", path: "./plugins/local-one" },
      },
      {
        name: "gh-one",
        source: {
          source: "github",
          repo: "becksclair/external-repo",
          ref: "main",
          path: "sub/gh-one",
        },
      },
    ],
  };

  const mockFetch = (async (input: RequestInfo | URL) => {
    const href = String(input);
    if (
      href ===
      "https://raw.githubusercontent.com/becksclair/heliasar-marketplace/main/.agents/plugins/marketplace.json"
    ) {
      return Response.json(catalogJson);
    }
    if (href === "https://codeload.github.com/becksclair/heliasar-marketplace/tar.gz/main") {
      return new Response(repoArchiveBytes, { status: 200 });
    }
    if (href === "https://codeload.github.com/becksclair/external-repo/tar.gz/main") {
      return new Response(ghSubdirArchiveBytes, { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const catalog = await fetchMarketplaceCatalog(
    "https://github.com/becksclair/heliasar-marketplace",
    {
      fetchFn: mockFetch,
    },
  );
  expect(catalog.plugins.map((p) => p.name)).toEqual(["local-one", "gh-one"]);

  const localRes = await installFromMarketplace(
    "heliasar",
    "https://github.com/becksclair/heliasar-marketplace",
    "local-one",
    {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      fetchFn: mockFetch,
    },
  );
  expect(localRes.plugin).toBe("local-one");
  expect(localRes.skills).toEqual(["sample-skill"]);

  const ghRes = await installFromMarketplace(
    "heliasar",
    "https://github.com/becksclair/heliasar-marketplace",
    "gh-one",
    {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      fetchFn: mockFetch,
    },
  );
  expect(ghRes.plugin).toBe("gh-one");
  expect(env.ledger.plugins.getInstallation("gh-one")?.source).toEqual({
    kind: "marketplace",
    marketplaceId: "heliasar",
    plugin: "gh-one",
    url: "https://github.com/becksclair/heliasar-marketplace",
  });

  // Marketplace entry whose archive declares a different plugin name must be rejected.
  const mismatchArchive = await new Bun.Archive(
    {
      "plugin.json": samplePluginFiles("unrelated-plugin")["plugin.json"],
    },
    { compress: "gzip" },
  ).bytes();
  const mismatchFetch = (async (input: RequestInfo | URL) => {
    const href = String(input);
    if (href.endsWith("/marketplace.json")) {
      return Response.json({
        name: "bad",
        plugins: [
          {
            name: "expected-plugin",
            source: { source: "archive", url: "https://files.example.test/p.tar.gz" },
          },
        ],
      });
    }
    if (href === "https://files.example.test/p.tar.gz") {
      return new Response(mismatchArchive, { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;
  await expect(
    installFromMarketplace("bad", "https://github.com/becksclair/bad-mp", "expected-plugin", {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      fetchFn: mismatchFetch,
    }),
  ).rejects.toThrow('declared name "unrelated-plugin", expected "expected-plugin"');

  for (const unsafeTarget of [
    "http://127.0.0.1:8080/secret.tar.gz",
    "https://[::ffff:127.0.0.1]/secret.tar.gz",
    "https://[fe90::1]/secret.tar.gz",
  ]) {
    const redirectFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: unsafeTarget },
      })) as unknown as typeof fetch;
    await expect(
      installFullPluginPackage("https://files.example.test/redirect.tar.gz", {
        pluginsRoot: env.pluginsRoot,
        stateDirectory: env.stateDirectory,
        stateStore: env.ledger.plugins,
        grants: env.grants,
        fetchFn: redirectFetch,
      }),
    ).rejects.toThrow("Refused unsafe archive download URL");
  }

  // Archive containing .claude-plugin/README.md + .claude-plugin/plugin.json keeps .claude-plugin prefix.
  const claudeArchive = await new Bun.Archive(
    {
      ".claude-plugin/README.md": "# Notes",
      ".claude-plugin/plugin.json": JSON.stringify({ name: "claude-pack", version: "1.0.0" }),
    },
    { compress: "gzip" },
  ).bytes();
  const claudeTar = join(env.dir, "claude-pack.tar.gz");
  writeFileSync(claudeTar, claudeArchive);
  const claudeRes = await installFullPluginPackage(claudeTar, {
    pluginsRoot: env.pluginsRoot,
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
  });
  expect(claudeRes.plugin).toBe("claude-pack");

  // Uninstalling a plugin whose directory is already gone still clears orphaned SQLite grants.
  env.grants.enable({ plugin: "ghost-plugin", server: "s1" }, "rev-1");
  await expect(
    uninstallFullPluginPackage("../escape", {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
    }),
  ).rejects.toThrow("Invalid plugin name");
  const ghostRemoved = await uninstallFullPluginPackage("ghost-plugin", {
    pluginsRoot: env.pluginsRoot,
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
  });
  expect(ghostRemoved).toEqual({ removed: false });
  expect(env.grants.get({ plugin: "ghost-plugin", server: "s1" })).toBeNull();
});

test("CLI overseerd plugins install and uninstall round-trip cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-plugin-cli-"));
  const srcDir = join(dir, "cli-src");
  const pluginsRoot = join(dir, "plugins");
  const database = join(dir, "ledger.sqlite");
  const entrypoint = join(import.meta.dir, "main.ts");
  try {
    mkdirSync(join(srcDir, "skills/sample-skill/references"), { recursive: true });
    for (const [rel, content] of Object.entries(samplePluginFiles("cli-connector"))) {
      writeFileSync(join(srcDir, rel), content);
    }

    const env = { HOME: dir, OVERSEER_DATABASE: database };
    const installed = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        entrypoint,
        "plugins",
        "install",
        srcDir,
        "--permission",
        "full_access",
        "--root",
        pluginsRoot,
      ],
      { cwd: dir, env },
    );
    expect(installed.exitCode).toBe(0);
    const installJson = JSON.parse(installed.stdout.toString()) as {
      plugin: string;
      permissionTier: string;
      enabled: boolean;
    };
    expect(installJson.plugin).toBe("cli-connector");
    expect(installJson.permissionTier).toBe("full_access");
    expect(installJson.enabled).toBe(true);
    expect(existsSync(join(pluginsRoot, "cli-connector/plugin.json"))).toBe(true);

    const uninstalled = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        entrypoint,
        "plugins",
        "uninstall",
        "cli-connector",
        "--root",
        pluginsRoot,
      ],
      { cwd: dir, env },
    );
    expect(uninstalled.exitCode).toBe(0);
    expect(JSON.parse(uninstalled.stdout.toString())).toEqual({
      plugin: "cli-connector",
      removed: true,
    });
    expect(existsSync(join(pluginsRoot, "cli-connector"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uses selective GitHub Trees download to skip large binaries and scopes Bearer token to GitHub hosts", async () => {
  using env = makeTempEnv();
  const files = samplePluginFiles("sky-cua");
  const requestedUrls: string[] = [];
  const authHeaders = new Map<string, string | null>();

  const mpSha = "deadbeef".repeat(5);
  const privSha = "cafebabe".repeat(5);

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = String(input);
    requestedUrls.push(href);
    const headers = new Headers(init?.headers);
    authHeaders.set(href, headers.get("authorization"));

    if (
      href ===
      "https://raw.githubusercontent.com/becksclair/heliasar-marketplace/main/.agents/plugins/marketplace.json"
    ) {
      return Response.json({
        name: "Heliasar",
        plugins: [{ name: "sky-cua", source: { source: "local", path: "./plugins/sky-cua" } }],
      });
    }
    if (
      href ===
      "https://api.github.com/repos/becksclair/heliasar-marketplace/git/trees/main?recursive=1"
    ) {
      return Response.json({
        sha: mpSha,
        truncated: false,
        tree: [
          { path: "plugins/sky-cua/plugin.json", type: "blob", size: files["plugin.json"].length },
          { path: "plugins/sky-cua/mcp.json", type: "blob", size: files["mcp.json"].length },
          {
            path: "plugins/sky-cua/skills/sample-skill/SKILL.md",
            type: "blob",
            size: files["skills/sample-skill/SKILL.md"].length,
          },
          // Huge binary that would exceed the 32 MiB archive limit if a tarball were downloaded.
          { path: "plugins/sky-cua/bin/sky-cua-service", type: "blob", size: 55_000_000 },
          { path: "plugins/other-plugin/plugin.json", type: "blob", size: 100 },
        ],
      });
    }
    if (
      href ===
      `https://raw.githubusercontent.com/becksclair/heliasar-marketplace/${mpSha}/plugins/sky-cua/plugin.json`
    ) {
      return new Response(files["plugin.json"]);
    }
    if (
      href ===
      `https://raw.githubusercontent.com/becksclair/heliasar-marketplace/${mpSha}/plugins/sky-cua/mcp.json`
    ) {
      return new Response(files["mcp.json"]);
    }
    if (
      href ===
      `https://raw.githubusercontent.com/becksclair/heliasar-marketplace/${mpSha}/plugins/sky-cua/skills/sample-skill/SKILL.md`
    ) {
      return new Response(files["skills/sample-skill/SKILL.md"]);
    }
    if (
      href ===
      "https://api.github.com/repos/becksclair/private-connector/git/trees/main?recursive=1"
    ) {
      return Response.json({
        sha: privSha,
        truncated: false,
        tree: [
          { path: "plugin.json", type: "blob", size: files["plugin.json"].length },
          { path: "mcp.json", type: "blob", size: files["mcp.json"].length },
        ],
      });
    }
    if (
      href ===
      `https://raw.githubusercontent.com/becksclair/private-connector/${privSha}/plugin.json`
    ) {
      return new Response(samplePluginFiles("private-connector")["plugin.json"]);
    }
    if (
      href === `https://raw.githubusercontent.com/becksclair/private-connector/${privSha}/mcp.json`
    ) {
      return new Response(samplePluginFiles("private-connector")["mcp.json"]);
    }
    if (href === "https://codeload.github.com/becksclair/redirect-repo/tar.gz/main") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://storage.example.test/archive.tar.gz" },
      });
    }
    if (href === "https://storage.example.test/archive.tar.gz") {
      const tar = await new Bun.Archive(samplePluginFiles("redirected-pack"), {
        compress: "gzip",
      }).bytes();
      return new Response(tar, { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const installed = await installFromMarketplace(
    "heliasar",
    "https://github.com/becksclair/heliasar-marketplace",
    "sky-cua",
    {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      fetchFn: mockFetch,
    },
  );
  expect(installed.plugin).toBe("sky-cua");
  expect(installed.skills).toEqual(["sample-skill"]);
  expect(requestedUrls.some((u) => u.includes("codeload.github.com"))).toBe(false);
  expect(requestedUrls.some((u) => u.includes("sky-cua-service"))).toBe(false);

  const directRes = await installFullPluginPackage(
    "https://github.com/becksclair/private-connector",
    {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      githubToken: "ghp_secret_test_token",
      fetchFn: mockFetch,
    },
  );
  expect(directRes.plugin).toBe("private-connector");
  expect(
    authHeaders.get(
      "https://api.github.com/repos/becksclair/private-connector/git/trees/main?recursive=1",
    ),
  ).toBe("Bearer ghp_secret_test_token");
  expect(
    authHeaders.get(
      `https://raw.githubusercontent.com/becksclair/private-connector/${privSha}/plugin.json`,
    ),
  ).toBe("Bearer ghp_secret_test_token");

  // Redirect from codeload.github.com to a third-party CDN must NOT carry the GitHub Bearer token.
  const redirectRes = await installFullPluginPackage(
    "https://codeload.github.com/becksclair/redirect-repo/tar.gz/main",
    {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      githubToken: "ghp_secret_test_token",
      fetchFn: mockFetch,
    },
  );
  expect(redirectRes.plugin).toBe("redirected-pack");
  expect(authHeaders.get("https://codeload.github.com/becksclair/redirect-repo/tar.gz/main")).toBe(
    "Bearer ghp_secret_test_token",
  );
  expect(authHeaders.get("https://storage.example.test/archive.tar.gz")).toBeNull();
});

test("rejects GitHub path traversal, Tailscale/CGNAT/local URLs, and installs GitHub release archives verbatim", async () => {
  using env = makeTempEnv();

  // S1: GitHub release & archive URLs must NOT be parsed as repo roots.
  expect(
    parseGitHubRepoUrl("https://github.com/owner/repo/releases/download/v1.0.0/pack.tar.gz"),
  ).toBeUndefined();
  expect(
    parseGitHubRepoUrl("https://github.com/owner/repo/archive/refs/tags/v1.0.0.tar.gz"),
  ).toBeUndefined();
  expect(parseGitHubRepoUrl("https://github.com/owner/repo?tab=readme")).toBeUndefined();
  expect(parseGitHubRepoUrl("https://github.com/owner/repo/tree/main/plugins/foo")).toEqual({
    owner: "owner",
    repo: "repo",
    ref: "main",
    path: "plugins/foo",
  });

  // S2: Dot segments in owner/repo must be rejected.
  expect(parseGitHubRepoUrl("https://github.com/../user")).toBeUndefined();
  expect(parseGitHubRepoUrl("https://github.com/owner/..")).toBeUndefined();
  expect(parseGitHubRepoUrl("https://github.com/.hidden/repo")).toBeUndefined();

  // S10: Tailscale CGNAT, multicast, and internal/local/ts.net hostnames must be rejected.
  for (const unsafe of [
    "https://100.64.0.1/a.tar.gz",
    "https://100.127.255.254/a.tar.gz",
    "https://224.0.0.1/a.tar.gz",
    "https://vesper.tailnet.ts.net/a.tar.gz",
    "https://box.local/a.tar.gz",
    "https://svc.internal/a.tar.gz",
  ]) {
    expect(isSafeHttpsArchiveUrl(new URL(unsafe))).toBe(false);
  }

  // Installing a GitHub Releases .tar.gz with SHA-256 downloads the release asset verbatim.
  const releaseTar = await new Bun.Archive(samplePluginFiles("release-pack"), {
    compress: "gzip",
  }).bytes();
  const sha = createHash("sha256").update(releaseTar).digest("hex");
  const releaseUrl =
    "https://github.com/becksclair/release-pack/releases/download/v1.0.0/pack.tar.gz";
  const releaseFetch = (async (input: RequestInfo | URL) => {
    if (String(input) === releaseUrl) return new Response(releaseTar, { status: 200 });
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const installed = await installFullPluginPackage(releaseUrl, {
    pluginsRoot: env.pluginsRoot,
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
    expectedSha256: sha,
    fetchFn: releaseFetch,
  });
  expect(installed.plugin).toBe("release-pack");
});

test("installs and upgrades Codex-compatible marketplace plugin preserving overseer.mcpAuth and updated skill", async () => {
  using env = makeTempEnv();
  const mpRoot = join(env.dir, "marketplace");
  const pluginDir = join(mpRoot, "plugins/codex-compat-mcp");
  mkdirSync(join(mpRoot, ".agents/plugins"), { recursive: true });
  mkdirSync(join(pluginDir, "skills/triage"), { recursive: true });

  const writeMarketplace = (version: string, skillBody: string) => {
    writeFileSync(
      join(mpRoot, ".agents/plugins/marketplace.json"),
      JSON.stringify({
        name: "Heliasar",
        plugins: [
          {
            name: "codex-compat-mcp",
            version,
            description: "Codex + Overseer compatible plugin",
            source: { source: "local", path: "./plugins/codex-compat-mcp" },
            policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
            category: "Productivity",
            provenance: {
              contentDigest: `sha256:${"a".repeat(64)}`,
              sourceRepo: "becksclair/codex-compat-mcp",
              sourceCommit: "b".repeat(40),
            },
          },
        ],
      }),
    );
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "codex-compat-mcp",
        version,
        description: "Codex + Overseer compatible plugin",
        extensions: {
          "com.openai": {
            interface: {
              displayName: "Codex Compat",
              shortDescription: "Compat test",
            },
          },
          overseer: {
            mcpAuth: {
              compat: {
                type: "oauth",
                client: { mode: "dcr" },
                baseScopes: ["compat:read"],
                defaultScopes: ["compat:read", "compat:write"],
              },
            },
          },
        },
      }),
    );
    writeFileSync(
      join(pluginDir, "mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: {
          compat: {
            type: "streamable-http",
            url: "https://compat.example.test/mcp",
          },
        },
      }),
    );
    writeFileSync(
      join(pluginDir, "skills/triage/SKILL.md"),
      `---\nname: triage\ndescription: Triage workflow.\n---\n${skillBody}\n`,
    );
  };

  writeMarketplace("1.0.0", "Initial v1 instructions.");
  const first = await installFromMarketplace("heliasar", mpRoot, "codex-compat-mcp", {
    pluginsRoot: env.pluginsRoot,
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
  });
  expect(first.version).toBe("1.0.0");
  expect(first.mcpServers).toEqual(["compat"]);

  const { discoverPortablePluginPackages, readPortablePluginSkillContent } =
    await import("./portable-plugins.ts");
  const { getPortableMcpOAuthStatus, requestedScopesForAuth } =
    await import("./portable-mcp-oauth.ts");
  const { PluginManager } = await import("./plugin-manager.ts");
  const { PortableMcpPool } = await import("./portable-mcp-pool.ts");

  const pool = new PortableMcpPool({
    grants: env.grants,
    stateStore: env.ledger.plugins,
    stateDirectory: env.stateDirectory,
    roots: [env.pluginsRoot],
  });
  const manager = new PluginManager({
    pluginsRoot: env.pluginsRoot,
    discoveryRoots: [env.pluginsRoot],
    stateDirectory: env.stateDirectory,
    stateStore: env.ledger.plugins,
    grants: env.grants,
    pool,
  });
  try {
    const firstSnap = await manager.snapshot();
    const firstPlugin = firstSnap.plugins.find((p) => p.name === "codex-compat-mcp");
    expect(firstPlugin?.version).toBe("1.0.0");
    expect(firstPlugin?.mcpServers[0]?.oauthStatus).toBe("needs_auth");

    const firstDiscovered = await discoverPortablePluginPackages([env.pluginsRoot]);
    expect(firstDiscovered.diagnostics).toEqual([]);
    const firstServer = firstDiscovered.plugins[0]?.components.mcpServers[0];
    expect(firstServer?.declaration.type).toBe("streamable-http");
    if (firstServer?.declaration.type === "streamable-http") {
      expect(requestedScopesForAuth(firstServer.declaration.auth, true)).toBe("compat:read");
      expect(requestedScopesForAuth(firstServer.declaration.auth, false)).toBe(
        "compat:read compat:write",
      );
      expect(
        await getPortableMcpOAuthStatus(
          env.stateDirectory,
          { plugin: "codex-compat-mcp", server: "compat" },
          firstServer.declaration.url,
          firstServer.declaration.auth?.type === "oauth",
        ),
      ).toBe("disconnected");
    }

    // Skill-only upgrade with patch bump must update installed skill content and retain OAuth auth.
    writeMarketplace("1.0.1", "Updated v1.0.1 skill instructions.");
    const upgraded = await installFromMarketplace("heliasar", mpRoot, "codex-compat-mcp", {
      pluginsRoot: env.pluginsRoot,
      stateDirectory: env.stateDirectory,
      stateStore: env.ledger.plugins,
      grants: env.grants,
      replace: true,
    });
    expect(upgraded.version).toBe("1.0.1");
    const upgradedSkill = await readPortablePluginSkillContent(
      upgraded.destination,
      "skills/triage/SKILL.md",
    );
    expect(upgradedSkill.body).toContain("Updated v1.0.1 skill instructions.");

    const upgradedSnap = await manager.snapshot();
    const upgradedPlugin = upgradedSnap.plugins.find((p) => p.name === "codex-compat-mcp");
    expect(upgradedPlugin?.version).toBe("1.0.1");
    expect(upgradedPlugin?.mcpServers[0]?.oauthStatus).toBe("needs_auth");
  } finally {
    await manager.close();
    await pool.close();
  }
});

test("updates keep the sign-in at the same address and clear obsolete permission requests", async () => {
  using env = makeTempEnv();
  const options = { ...env, stateStore: env.ledger.plugins, replace: true };
  const src = join(env.dir, "src");
  mkdirSync(join(src, "skills/sample-skill/references"), { recursive: true });
  const plugin = "notes";
  const serverUrl = "https://notes.example.test/mcp";
  const id = { plugin, server: "sample" };
  const files = samplePluginFiles(plugin, serverUrl);
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(src, file), contents);
  const connect = async () => {
    const provider = new OverseerMcpOAuthProvider({ ...options, id, serverUrl, interactive: true });
    await provider.saveTokens({ access_token: "invented-token", token_type: "Bearer" });
    const send = renewExpiredSignIn(
      provider,
      serverUrl,
      async () =>
        new Response(null, {
          status: 403,
          headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="notes:share"' },
        }),
    );
    await expect(send(serverUrl)).rejects.toThrow("wider permission");
  };
  const state = () => readPortableMcpSignIn(env.stateDirectory, id, serverUrl, true);
  await installFullPluginPackage(src, options);
  await connect();
  await installFullPluginPackage(src, options);
  expect(await state()).toMatchObject({ status: "connected", scopeStatus: "requested" });

  for (const changed of [
    files["mcp.json"].replace("sample.write", "sample.other"),
    files["mcp.json"].replace(
      '"type":"streamable-http"',
      '"type":"streamable-http","headers":{"X-Version":"2"}',
    ),
  ]) {
    writeFileSync(join(src, "mcp.json"), changed);
    await installFullPluginPackage(src, options);
    expect((await state()).status).toBe("connected");
    expect((await state()).scopeStatus).toBeUndefined();
    await connect();
  }
  await installFullPluginPackage(src, {
    ...options,
    sourceMetadata: { kind: "archive", path: "https://notes.example.test/v2.tar.gz" },
  });
  expect((await state()).status).toBe("connected");
  expect((await state()).scopeStatus).toBeUndefined();
  await connect();
  writeFileSync(
    join(src, "mcp.json"),
    files["mcp.json"].replace(serverUrl, "https://other.example.test/mcp"),
  );
  await installFullPluginPackage(src, options);
  expect((await state()).status).toBe("disconnected");
  expect((await state()).scopeStatus).toBeUndefined();
  writeFileSync(join(src, "mcp.json"), files["mcp.json"]);
  await installFullPluginPackage(src, options);
  await connect();
  await uninstallFullPluginPackage(plugin, options);
  expect((await state()).status).toBe("disconnected");
  expect((await state()).scopeStatus).toBeUndefined();
});
