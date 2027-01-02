import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { note, protectText } from "./diagnostic-note.ts";
import { clearRuntimeSecrets, sanitize } from "./diagnostic-sanitize.ts";
import {
  createOnePasswordToolBinding,
  extractOnePasswordReferences,
  maskOnePasswordReferences,
  inspectServiceAccountTokenFile,
  OnePasswordError,
  OnePasswordSecretPlane,
  OP_LIST_ITEMS_TOOL_NAME,
  OP_RESOLVE_SECRET_TOOL_NAME,
  parseOnePasswordReference,
  type OnePasswordItem,
  type OnePasswordItemSummary,
  type OnePasswordSdkClientLike,
  type OnePasswordSdkLike,
  type OnePasswordVaultSummary,
} from "./onepassword-secrets.ts";

class MockDesktopAuth {
  constructor(readonly accountName: string) {}
}

function createMockSdk(options: {
  saVaults?: OnePasswordVaultSummary[];
  saItems?: Record<string, OnePasswordItemSummary[]>;
  saSecrets?: Record<string, string>;
  /** Whole items by id. */
  fields?: Record<string, OnePasswordItem["fields"]>;
  desktopVaults?: OnePasswordVaultSummary[];
  desktopItems?: Record<string, OnePasswordItemSummary[]>;
  desktopSecrets?: Record<string, string>;
  onCreateClient?: (auth: string | unknown) => void;
}): OnePasswordSdkLike {
  const get = async (_vaultId: string, itemId: string) => ({
    fields: options.fields?.[itemId] ?? [],
  });
  const saClient: OnePasswordSdkClientLike = {
    vaults: {
      async list() {
        return options.saVaults ?? [{ id: "v-agents", title: "Agents" }];
      },
    },
    items: {
      async list(vaultId: string) {
        return options.saItems?.[vaultId] ?? [];
      },
      get,
    },
    secrets: {
      async resolve(ref: string) {
        const value = options.saSecrets?.[ref];
        if (value === undefined) throw new Error(`SA secret not found: ${ref}`);
        return value;
      },
    },
  };
  const desktopClient: OnePasswordSdkClientLike = {
    vaults: {
      async list() {
        return options.desktopVaults ?? [{ id: "v-personal", title: "Personal" }];
      },
    },
    items: {
      async list(vaultId: string) {
        return options.desktopItems?.[vaultId] ?? [];
      },
      get,
    },
    secrets: {
      async resolve(ref: string) {
        const value = options.desktopSecrets?.[ref];
        if (value === undefined) throw new Error(`Desktop secret not found: ${ref}`);
        return value;
      },
    },
  };

  return {
    DesktopAuth: MockDesktopAuth,
    async createClient(config) {
      options.onCreateClient?.(config.auth);
      if (config.auth instanceof MockDesktopAuth) return desktopClient;
      if (typeof config.auth === "string" && config.auth.length > 0) return saClient;
      throw new Error("Invalid auth");
    },
  };
}

afterEach(() => {
  clearRuntimeSecrets();
});

test("masking hides whole references, including names with spaces", () => {
  for (const [value, masked] of [
    ["op://Agents/Fixture A/token", "op://"],
    ["Bearer op://Agents/Fixture A/token", "Bearer op://"],
    ["https://x.test/?a=op://Agents/A/t", "https://x.test/?a=op://"],
    ["plain", "plain"],
    ["op://bad", "op://bad"],
  ] as const)
    expect(maskOnePasswordReferences(value)).toBe(masked);
});

test("parseOnePasswordReference and extractOnePasswordReferences accept 3- and 4-segment refs and fail closed on malformed refs", () => {
  expect(parseOnePasswordReference("op://Agents/GitHub/token")).toEqual({
    raw: "op://Agents/GitHub/token",
    vault: "Agents",
    item: "GitHub",
    field: "token",
  });
  expect(parseOnePasswordReference("op://Personal/Bank/API Keys/secret")).toEqual({
    raw: "op://Personal/Bank/API Keys/secret",
    vault: "Personal",
    item: "Bank",
    section: "API Keys",
    field: "secret",
  });
  expect(() => parseOnePasswordReference("op://Agents/OnlyTwo")).toThrow(OnePasswordError);
  expect(() => parseOnePasswordReference("op://Agents//token")).toThrow(OnePasswordError);
  expect(() => parseOnePasswordReference("not-op://Agents/Item/field")).toThrow(OnePasswordError);

  const embedded = extractOnePasswordReferences("Bearer op://Agents/MyApi/credential");
  expect(embedded).toHaveLength(1);
  expect(embedded[0]!.parsed).toMatchObject({
    vault: "Agents",
    item: "MyApi",
    field: "credential",
  });

  // Malformed embedded op:// fails closed instead of silently skipping.
  expect(() => extractOnePasswordReferences("Bearer op://Agents/Broken")).toThrow(OnePasswordError);
});

test("POSIX token file permission checks reject symlinks, group/world-readable files, and insecure parents, and atomic write enforces 0600 without storing token in JSON config", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-op-perms-"));
  const secureDir = join(root, "secure");
  mkdirSync(secureDir, { mode: 0o700 });
  const configPath = join(secureDir, "onepassword.json");
  const tokenPath = join(secureDir, "1password-sa.token");

  try {
    const plane = new OnePasswordSecretPlane({
      configPath,
      defaultTokenPath: tokenPath,
      platform: "darwin",
      sdkLoader: async () => createMockSdk({}),
    });

    // Missing token file initially.
    const initial = await plane.snapshot();
    expect(initial.tokenConfigured).toBe(false);
    expect(initial.tokenStatus).toBe("missing");

    // Atomic write sets 0600 on both token file and config file, and never puts token in JSON.
    const rawToken = "ops_super_secret_service_account_token_12345";
    const updated = await plane.updateSettings({
      enabled: true,
      serviceAccountTokenPath: tokenPath,
      serviceAccountToken: rawToken,
      allowedServiceAccountVaults: ["Agents"],
    });
    expect(updated.tokenConfigured).toBe(true);
    expect(updated.tokenStatus).toBe("ok");
    expect(JSON.stringify(updated)).not.toContain(rawToken);
    expect(readFileSync(configPath, "utf8")).not.toContain(rawToken);
    expect(lstatSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(lstatSync(configPath).mode & 0o777).toBe(0o600);

    // Group/world-readable token file is rejected.
    chmodSync(tokenPath, 0o644);
    const insecure = inspectServiceAccountTokenFile(tokenPath, "darwin");
    expect(insecure.ok).toBe(false);
    expect(insecure.status).toBe("insecure_permissions");

    // Restore 0600 -> valid again.
    chmodSync(tokenPath, 0o600);
    expect(inspectServiceAccountTokenFile(tokenPath, "darwin").ok).toBe(true);

    // Symlink token file is rejected.
    const linkPath = join(secureDir, "symlink.token");
    symlinkSync(tokenPath, linkPath);
    const linkResult = inspectServiceAccountTokenFile(linkPath, "darwin");
    expect(linkResult.ok).toBe(false);
    expect(linkResult.status).toBe("not_regular_file");

    // World-writable parent directory is rejected.
    const writableDir = join(root, "world-writable");
    mkdirSync(writableDir, { mode: 0o777 });
    chmodSync(writableDir, 0o777);
    const badParentToken = join(writableDir, "sa.token");
    writeFileSync(badParentToken, `${rawToken}\n`, { mode: 0o600 });
    chmodSync(badParentToken, 0o600);
    const badParentResult = inspectServiceAccountTokenFile(badParentToken, "darwin");
    expect(badParentResult.ok).toBe(false);
    expect(badParentResult.status).toBe("insecure_permissions");

    // Clear token file deletes it cleanly.
    const cleared = await plane.updateSettings({ clearServiceAccountToken: true });
    expect(cleared.tokenConfigured).toBe(false);
    expect(cleared.tokenStatus).toBe("missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Dual-auth routing: Path 1 plugin injection uses Service Account ONLY, Path 2 routes SA vs macOS DesktopAuth and fails cleanly on non-macOS", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-op-dual-"));
  const secureDir = join(root, "secure");
  mkdirSync(secureDir, { mode: 0o700 });
  const configPath = join(secureDir, "onepassword.json");
  const tokenPath = join(secureDir, "1password-sa.token");
  const authSeen: string[] = [];

  try {
    const sdk = createMockSdk({
      saVaults: [{ id: "v-agents", title: "Agents" }],
      saItems: {
        "v-agents": [
          { id: "i-1", title: "GitHub Bot", category: "API_CREDENTIAL", vaultId: "v-agents" },
        ],
      },
      saSecrets: {
        "op://Agents/GitHub Bot/token": "ghs_agents_secret_9876543210",
      },
      desktopVaults: [{ id: "v-personal", title: "Personal" }],
      desktopItems: {
        "v-personal": [
          {
            id: "i-2",
            title: "Home Router",
            category: "LOGIN",
            vaultId: "v-personal",
            tags: ["home"],
            websites: [{ url: "https://router.local" }],
          },
        ],
      },
      desktopSecrets: {
        "op://Personal/Home Router/password": "personal-router-pass-9999",
      },
      onCreateClient(auth) {
        authSeen.push(auth instanceof MockDesktopAuth ? `desktop:${auth.accountName}` : "sa");
      },
    });

    const darwinPlane = new OnePasswordSecretPlane({
      configPath,
      defaultTokenPath: tokenPath,
      platform: "darwin",
      sdkLoader: async () => sdk,
    });
    await darwinPlane.updateSettings({
      enabled: true,
      serviceAccountTokenPath: tokenPath,
      serviceAccountToken: "ops_valid_service_account_token_abc123",
      desktopAccountName: "my.1password.com",
      allowedServiceAccountVaults: ["Agents"],
      allowedDesktopVaults: ["Personal"],
      allowedPluginSecretRefs: {
        "github-plugin/api": ["op://Agents/GitHub Bot/token"],
      },
    });

    // Path 1: Plugin op:// injection resolves SA-allowlisted & plugin-authorized ref cleanly.
    const header = await darwinPlane.resolvePluginString("Bearer op://Agents/GitHub Bot/token", {
      plugin: "github-plugin",
      server: "api",
    });
    expect(header).toEqual({ value: "Bearer ghs_agents_secret_9876543210", resolvedCount: 1 });
    expect(authSeen).toEqual(["sa"]);

    // Path 1: Another plugin server cannot reuse a secret not bound to it.
    await expect(
      darwinPlane.resolvePluginSecretReference("op://Agents/GitHub Bot/token", {
        plugin: "other-plugin",
        server: "api",
      }),
    ).rejects.toMatchObject({ code: "vault_denied" });

    // Path 1: Plugin injection MUST reject Desktop-only vaults (never triggers Touch ID for plugins).
    await expect(
      darwinPlane.resolvePluginSecretReference("op://Personal/Home Router/password", {
        plugin: "github-plugin",
        server: "api",
      }),
    ).rejects.toMatchObject({ code: "vault_denied" });
    expect(authSeen).toEqual(["sa"]);

    // Path 1: Unlisted vaults fail closed.
    await expect(
      darwinPlane.resolvePluginSecretReference("op://Unlisted/Item/secret", {
        plugin: "github-plugin",
        server: "api",
      }),
    ).rejects.toMatchObject({ code: "vault_denied" });

    // Path 1: Non-op URL schemes ending in "op://" must not be misdetected as 1Password refs.
    expect(
      await darwinPlane.resolvePluginString("desktop://host/item/field shop://a/b/c", {
        plugin: "github-plugin",
        server: "api",
      }),
    ).toEqual({ value: "desktop://host/item/field shop://a/b/c", resolvedCount: 0 });

    // S6: Token path writes/clears outside state dir or ~/.overseer or not ending in *.token fail closed.
    await expect(
      darwinPlane.updateSettings({
        serviceAccountTokenPath: "~/.ssh/id_ed25519",
        clearServiceAccountToken: true,
      }),
    ).rejects.toMatchObject({ code: "config_invalid" });

    // Path 2: Foreground tools route Personal to DesktopAuth and Agents to SA.
    const listed = await darwinPlane.listAllowlistedItems();
    expect(listed.vaultsChecked).toEqual(["Agents", "Personal"]);
    expect(listed.items.map((item) => `${item.vault}:${item.title}:${item.authMode}`)).toEqual([
      "Agents:GitHub Bot:service_account",
      "Personal:Home Router:desktop_app",
    ]);
    expect(authSeen).toEqual(["sa", "desktop:my.1password.com"]);

    // Test Connection verifies both modes and vault counts.
    const testRes = await darwinPlane.testConnection();
    expect(testRes.ok).toBe(true);
    expect(testRes.serviceAccount.reachableAllowlistedVaultCount).toBe(1);
    expect(testRes.desktopApp.reachableAllowlistedVaultCount).toBe(1);

    // On Linux (non-macOS), DesktopAuth fails cleanly with a clear error while SA still works.
    const linuxPlane = new OnePasswordSecretPlane({
      configPath,
      defaultTokenPath: tokenPath,
      platform: "linux",
      sdkLoader: async () => sdk,
    });
    const linuxSnap = await linuxPlane.snapshot();
    expect(linuxSnap.desktopAuthSupported).toBe(false);
    await expect(
      linuxPlane.resolveForegroundSecret("op://Personal/Home Router/password", {
        onExcludeFromHindsight: () => true,
        onProtectSecret: () => {},
      }),
    ).rejects.toMatchObject({ code: "desktop_unsupported" });

    const linuxTest = await linuxPlane.testConnection();
    expect(linuxTest.serviceAccount.ok).toBe(true);
    expect(linuxTest.desktopApp.ok).toBe(false);
    expect(linuxTest.desktopApp.error).toContain("only supported on macOS");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a saved login is read for its field from an allowed vault, and logs leave the password out", async () => {
  const folder = mkdtempSync(join(tmpdir(), "overseer-op-logins-"));
  chmodSync(folder, 0o700);
  const sdk = createMockSdk({
    saVaults: [
      { id: "v-home", title: "Home" },
      { id: "v-work", title: "Work" },
    ],
    saItems: {
      "v-home": [
        {
          id: "library",
          title: "Library",
          category: "Login",
          vaultId: "v-home",
          websites: [{ url: "https://library.example.com", autofillBehavior: "ExactDomain" }],
        },
      ],
      "v-work": [{ id: "work", title: "Work", category: "Login", vaultId: "v-work" }],
    },
    fields: {
      library: [
        { id: "username", fieldType: "Text", value: "invented-reader" },
        { id: "password", fieldType: "Concealed", value: "Invented-Pin-7731" },
        {
          id: "TOTP_1",
          fieldType: "Totp",
          value: "otpauth://totp/invented",
          details: { type: "Otp", content: { code: "481516" } },
        },
      ],
    },
  });
  const plane = new OnePasswordSecretPlane({
    configPath: join(folder, "onepassword.json"),
    defaultTokenPath: join(folder, "1password-sa.token"),
    platform: "linux",
    sdkLoader: async () => sdk,
  });
  try {
    await plane.updateSettings({
      enabled: true,
      serviceAccountToken: "ops_invented_token_for_logins",
      allowedServiceAccountVaults: ["Home"],
    });
    const logins = plane.savedLogins();
    const saved = await logins.list();
    expect(saved).toEqual([
      {
        id: "library",
        title: "Library",
        vault: "Home",
        websites: [{ url: "https://library.example.com", autofillBehavior: "ExactDomain" }],
      },
    ]);
    expect(await logins.read(saved[0]!, "username")).toBe("invented-reader");
    expect(await logins.read(saved[0]!, "password")).toBe("Invented-Pin-7731");
    expect(await logins.read(saved[0]!, "one_time_code")).toBe("481516");
    const logged = JSON.stringify(sanitize({ seen: "invented-reader Invented-Pin-7731 481516" }));
    expect(logged).toContain("invented-reader");
    expect(logged).not.toContain("Invented-Pin-7731");
    expect(logged).not.toContain("481516");
  } finally {
    plane.close();
    clearRuntimeSecrets();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("Foreground op_resolve_secret fails closed when Hindsight exclusion fails and scrubs plaintext from FlightRecorder + diagnostic-sanitize BEFORE returning", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-op-safety-"));
  const secureDir = join(root, "secure");
  mkdirSync(secureDir, { mode: 0o700 });
  const configPath = join(secureDir, "onepassword.json");
  const tokenPath = join(secureDir, "1password-sa.token");
  const recorder = new SessionFlightRecorder();
  const secretValue = "ultra-secret-vault-value-xyz789";

  try {
    let resolveCalled = 0;
    const sdk = createMockSdk({
      saVaults: [{ id: "v-agents", title: "Agents" }],
      saSecrets: {
        "op://Agents/Service/api_key": secretValue,
      },
    });
    const wrappedSdk: OnePasswordSdkLike = {
      DesktopAuth: sdk.DesktopAuth,
      async createClient(cfg) {
        const client = await sdk.createClient(cfg);
        return {
          ...client,
          secrets: {
            async resolve(ref: string) {
              resolveCalled += 1;
              return client.secrets.resolve(ref);
            },
          },
        };
      },
    };

    const plane = new OnePasswordSecretPlane({
      configPath,
      defaultTokenPath: tokenPath,
      platform: "darwin",
      sdkLoader: async () => wrappedSdk,
    });
    await plane.updateSettings({
      enabled: true,
      serviceAccountTokenPath: tokenPath,
      serviceAccountToken: "ops_valid_token_for_safety_test_999999",
      allowedServiceAccountVaults: ["Agents"],
    });

    // 1. If Hindsight exclusion returns false, op_resolve_secret MUST fail closed BEFORE calling SDK resolve.
    const deniedBinding = createOnePasswordToolBinding(plane, {
      isCurrent: () => true,
      sessionId: "sess-1",
      onExcludeFromHindsight: () => false,
      onProtectSecret: (secret) => protectText(secret),
    });
    const deniedResult = await deniedBinding.invoke(
      OP_RESOLVE_SECRET_TOOL_NAME,
      { reference: "op://Agents/Service/api_key" },
      { toolCallId: "tc-1" },
    );
    expect(deniedResult).toMatchObject({ kind: "denied" });
    expect(resolveCalled).toBe(0);

    // 2. When Hindsight exclusion succeeds, secret is scrubbed from BOTH prior & future flight-recorder
    //    events AND diagnostic-sanitize runtime registry BEFORE returning.
    const protectedOrder: string[] = [];
    let hindsightExcluded = false;
    // Record a diagnostic event beforehand containing the secret string to verify retroactive scrub.
    note("tool", { session: "sess-2", echo: `prior leak ${secretValue}` });

    const allowedBinding = createOnePasswordToolBinding(plane, {
      isCurrent: () => true,
      sessionId: "sess-2",
      onExcludeFromHindsight: () => {
        hindsightExcluded = true;
        protectedOrder.push("hindsight");
        return true;
      },
      onProtectSecret: (secret) => {
        protectedOrder.push(`protect:${secret === secretValue}`);
        protectText(secret);
      },
    });

    const okResult = await allowedBinding.invoke(
      OP_RESOLVE_SECRET_TOOL_NAME,
      { reference: "op://Agents/Service/api_key" },
      { toolCallId: "tc-2" },
    );
    expect(hindsightExcluded).toBe(true);
    expect(protectedOrder).toEqual(["hindsight", "protect:true"]);
    expect(okResult).toEqual({
      kind: "untrusted",
      source: "onepassword",
      data: {
        reference: "op://Agents/Service/api_key",
        vault: "Agents",
        authMode: "service_account",
        value: secretValue,
      },
    });

    // Future diagnostic events and direct sanitize() calls scrub the resolved plaintext automatically.
    note("tool", { session: "sess-2", after: `later ${secretValue}` });
    const events = recorder.query("sess-2").events;
    expect(JSON.stringify(events)).not.toContain(secretValue);
    expect(JSON.stringify(events)).toContain("[redacted]");
    expect(sanitize({ msg: `leaked ${secretValue}` })).toEqual({ msg: "leaked [redacted]" });

    // Unlisted vault denied by op_list_items too.
    const deniedList = await allowedBinding.invoke(
      OP_LIST_ITEMS_TOOL_NAME,
      { vault: "Private" },
      { toolCallId: "tc-3" },
    );
    expect(deniedList).toMatchObject({ kind: "denied" });
  } finally {
    recorder.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("setPluginSecretAllowed serializes concurrent grants and revokePluginSecrets scopes to one plugin", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-op-bindings-"));
  try {
    const plane = new OnePasswordSecretPlane({
      configPath: join(root, "onepassword.json"),
      defaultTokenPath: join(root, "1password-sa.token"),
      platform: "darwin",
    });

    await Promise.all([
      plane.setPluginSecretAllowed("alpha", "api", "op://Agents/Svc/key1", true),
      plane.setPluginSecretAllowed("alpha", "api", "op://Agents/Svc/key2", true),
      plane.setPluginSecretAllowed("beta", "api", "op://Agents/Other/key", true),
    ]);

    expect(await plane.listAllowedPluginSecretRefs()).toEqual({
      "alpha/api": ["op://Agents/Svc/key1", "op://Agents/Svc/key2"],
      "beta/api": ["op://Agents/Other/key"],
    });

    expect(await plane.revokePluginSecrets("alpha")).toBe(true);
    expect(await plane.revokePluginSecrets("alpha")).toBe(false);
    expect(await plane.listAllowedPluginSecretRefs()).toEqual({
      "beta/api": ["op://Agents/Other/key"],
    });

    // Interleaved updateSettings + setPluginSecretAllowed + atomic revokePluginSecret preserve
    // concurrent grants and never resurrect removed bindings.
    await Promise.all([
      plane.updateSettings({ enabled: true, allowedServiceAccountVaults: ["Agents"] }),
      plane.setPluginSecretAllowed("gamma", "api", "op://Agents/Gamma/k1", true),
      plane.setPluginSecretAllowed("gamma", "api", "op://Agents/Gamma/k2", true),
      plane.updateSettings({
        revokePluginSecret: { serverKey: "beta/api", reference: "op://Agents/Other/key" },
      }),
    ]);

    expect(await plane.listAllowedPluginSecretRefs()).toEqual({
      "gamma/api": ["op://Agents/Gamma/k1", "op://Agents/Gamma/k2"],
    });

    // Atomic revoke removes only the single referenced binding and leaves sibling refs intact.
    await plane.updateSettings({
      revokePluginSecret: { serverKey: "gamma/api", reference: "op://Agents/Gamma/k1" },
    });
    expect(await plane.listAllowedPluginSecretRefs()).toEqual({
      "gamma/api": ["op://Agents/Gamma/k2"],
    });

    // Cold-start loadConfig() racing with setPluginSecretAllowed() never clobbers the new binding.
    const coldPlane = new OnePasswordSecretPlane({
      configPath: join(root, "onepassword.json"),
      defaultTokenPath: join(root, "1password-sa.token"),
      platform: "darwin",
    });
    await Promise.all([
      coldPlane.loadConfig(),
      coldPlane.setPluginSecretAllowed("delta", "api", "op://Agents/Delta/k1", true),
    ]);
    expect(await coldPlane.listAllowedPluginSecretRefs()).toEqual({
      "gamma/api": ["op://Agents/Gamma/k2"],
      "delta/api": ["op://Agents/Delta/k1"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
