import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearRuntimeSecrets } from "./diagnostic-sanitize.ts";
import { OnePasswordSecretPlane, type OnePasswordSdkLike } from "./onepassword-secrets.ts";
import { createControlService } from "./service.ts";

class FakeDesktopAuth {
  constructor(readonly accountName: string) {}
}

function mockSdk(): OnePasswordSdkLike {
  return {
    DesktopAuth: FakeDesktopAuth,
    async createClient(config) {
      if (config.auth instanceof FakeDesktopAuth) {
        return {
          vaults: {
            async list() {
              return [{ id: "v-p", title: "Personal" }];
            },
          },
          items: {
            async list() {
              return [];
            },
            get: async () => ({ fields: [] }),
          },
          secrets: {
            async resolve() {
              return "desktop-val";
            },
          },
        };
      }
      return {
        vaults: {
          async list() {
            return [
              { id: "v-a", title: "Agents" },
              { id: "v-s", title: "Shared" },
            ];
          },
        },
        items: {
          async list() {
            return [];
          },
          get: async () => ({ fields: [] }),
        },
        secrets: {
          async resolve() {
            return "sa-val";
          },
        },
      };
    },
  };
}

afterEach(() => {
  clearRuntimeSecrets();
});

test("HTTP routes GET/PUT /v1/settings/onepassword and POST /v1/settings/onepassword/test enforce admin auth, never echo tokens, and report reachable vaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-op-routes-"));
  const secureDir = join(root, "secure");
  mkdirSync(secureDir, { mode: 0o700 });
  const configPath = join(secureDir, "onepassword.json");
  const tokenPath = join(secureDir, "1password-sa.token");
  let settingsChangedCount = 0;

  const plane = new OnePasswordSecretPlane({
    configPath,
    defaultTokenPath: tokenPath,
    platform: "darwin",
    sdkLoader: async () => mockSdk(),
  });

  const service = createControlService({
    port: 0,
    onePassword: plane,
    onOnePasswordSettingsChanged: () => {
      settingsChangedCount += 1;
    },
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer admin-token") return { kind: "admin", ownedDesktop: true };
      if (auth === "Bearer device-token") return { kind: "device", deviceId: "dev-1" };
      return false;
    },
  });

  const origin = `http://${service.server.hostname}:${service.server.port}`;
  try {
    // 1. Unauthenticated rejected.
    expect((await fetch(`${origin}/v1/settings/onepassword`)).status).toBe(401);

    // 2. Initial GET returns token-free defaults.
    const initialRes = await fetch(`${origin}/v1/settings/onepassword`, {
      headers: { authorization: "Bearer admin-token" },
    });
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as Record<string, unknown>;
    expect(initialBody).toMatchObject({
      enabled: false,
      tokenConfigured: false,
      tokenStatus: "missing",
      desktopAuthSupported: true,
    });

    // 3. Non-admin device cannot PUT settings or POST test.
    const forbiddenPut = await fetch(`${origin}/v1/settings/onepassword`, {
      method: "PUT",
      headers: {
        authorization: "Bearer device-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(forbiddenPut.status).toBe(403);
    const forbiddenTest = await fetch(`${origin}/v1/settings/onepassword/test`, {
      method: "POST",
      headers: { authorization: "Bearer device-token" },
    });
    expect(forbiddenTest.status).toBe(403);

    // 4. Admin PUT writes 0600 SA token file and persists non-secret config; response NEVER echoes raw token.
    const rawToken = "ops_route_secret_token_never_echoed_567890";
    const putRes = await fetch(`${origin}/v1/settings/onepassword`, {
      method: "PUT",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        enabled: true,
        serviceAccountTokenPath: tokenPath,
        serviceAccountToken: rawToken,
        desktopAccountName: "my.1password.com",
        allowedServiceAccountVaults: ["Agents", "MissingVault"],
        allowedDesktopVaults: ["Personal"],
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).not.toContain(rawToken);
    const putBody = JSON.parse(putText) as Record<string, unknown>;
    expect(putBody).toMatchObject({
      enabled: true,
      tokenConfigured: true,
      tokenStatus: "ok",
      desktopAccountName: "my.1password.com",
      allowedServiceAccountVaults: ["Agents", "MissingVault"],
      allowedDesktopVaults: ["Personal"],
    });
    expect(settingsChangedCount).toBe(1);
    expect(readFileSync(configPath, "utf8")).not.toContain(rawToken);

    // 5. POST /v1/settings/onepassword/test reports per-mode status & reachable allowlisted vault count.
    const testRes = await fetch(`${origin}/v1/settings/onepassword/test`, {
      method: "POST",
      headers: { authorization: "Bearer admin-token" },
    });
    expect(testRes.status).toBe(200);
    const testText = await testRes.text();
    expect(testText).not.toContain(rawToken);
    const testBody = JSON.parse(testText) as {
      ok: boolean;
      serviceAccount: {
        ok: boolean;
        reachableAllowlistedVaultCount: number;
        matchedVaults: string[];
        missingVaults: string[];
      };
      desktopApp: {
        ok: boolean;
        reachableAllowlistedVaultCount: number;
        matchedVaults: string[];
      };
    };
    expect(testBody.ok).toBe(true);
    expect(testBody.serviceAccount).toMatchObject({
      ok: true,
      reachableAllowlistedVaultCount: 1,
      matchedVaults: ["Agents"],
      missingVaults: ["MissingVault"],
    });
    expect(testBody.desktopApp).toMatchObject({
      ok: true,
      reachableAllowlistedVaultCount: 1,
      matchedVaults: ["Personal"],
    });

    // 6. Conflicting PUT payload (set + clear token) fails with 400.
    const badPut = await fetch(`${origin}/v1/settings/onepassword`, {
      method: "PUT",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        serviceAccountToken: "ops_abc12345678901234567890",
        clearServiceAccountToken: true,
      }),
    });
    expect(badPut.status).toBe(400);
  } finally {
    await service.close();
    plane.close();
    rmSync(root, { recursive: true, force: true });
  }
});
