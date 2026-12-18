import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AuthorizedPluginSecretsList,
  listAuthorizedPluginSecretBindings,
  OnePasswordPanel,
  type OnePasswordPanelApi,
} from "./onepassword-panel.tsx";

const noopApi: OnePasswordPanelApi = {
  get: async () => ({
    enabled: false,
    platform: "darwin",
    desktopAuthSupported: true,
    serviceAccountTokenPath: "~/.overseer/1password-sa.token",
    tokenConfigured: false,
    tokenStatus: "missing",
    tokenStatusMessage: null,
    desktopAccountName: null,
    allowedServiceAccountVaults: [],
    allowedDesktopVaults: [],
    allowedPluginSecretRefs: {},
  }),
  update: async () => ({
    enabled: true,
    platform: "darwin",
    desktopAuthSupported: true,
    serviceAccountTokenPath: "~/.overseer/1password-sa.token",
    tokenConfigured: true,
    tokenStatus: "ok",
    tokenStatusMessage: null,
    desktopAccountName: "my.1password.com",
    allowedServiceAccountVaults: ["Agents"],
    allowedDesktopVaults: ["Personal"],
    allowedPluginSecretRefs: {
      "my-plugin/api": ["op://Agents/MyService/api_key"],
    },
  }),
  testConnection: async () => ({
    ok: true,
    enabled: true,
    serviceAccount: {
      configured: true,
      ok: true,
      reachableAllowlistedVaultCount: 1,
      allowlistedVaults: ["Agents"],
      matchedVaults: ["Agents"],
      missingVaults: [],
      error: null,
    },
    desktopApp: {
      configured: false,
      ok: false,
      reachableAllowlistedVaultCount: 0,
      allowlistedVaults: [],
      matchedVaults: [],
      missingVaults: [],
      error: null,
    },
  }),
};

test("OnePasswordPanel renders accessible structure, password-masked token field, Test Connection control, and theme-aware CSS", async () => {
  const html = renderToStaticMarkup(
    <OnePasswordPanel active={true} onBack={() => {}} api={noopApi} className="devices-panel" />,
  );
  expect(html).toContain('aria-labelledby="onepassword-panel-title"');
  expect(html).toContain("1Password");
  expect(html).toContain("Service Account (headless)");
  expect(html).toContain("Desktop App (macOS Touch ID)");
  expect(html).toContain('type="password"');
  expect(html).toContain("Test Connection");
  expect(html).toContain("Save settings");
  expect(html).toContain("Allowed Service Account vaults");
  expect(html).toContain("Allowed Desktop / Personal vaults");
  // Token file path and raw plugin op:// bindings textarea are intentionally absent from UI.
  expect(html).not.toContain("Token file path");
  expect(html).not.toContain("Allowed plugin op:// bindings");

  expect(listAuthorizedPluginSecretBindings(undefined)).toEqual([]);
  expect(
    listAuthorizedPluginSecretBindings({
      "z-plugin/api": ["op://Agents/Z/token"],
      "a-plugin/api": ["op://Agents/A/key", "op://Agents/A/secret"],
    }),
  ).toEqual([
    { serverKey: "a-plugin/api", reference: "op://Agents/A/key" },
    { serverKey: "a-plugin/api", reference: "op://Agents/A/secret" },
    { serverKey: "z-plugin/api", reference: "op://Agents/Z/token" },
  ]);

  expect(
    renderToStaticMarkup(
      <AuthorizedPluginSecretsList bindings={[]} busy={false} onRevoke={() => {}} />,
    ),
  ).toBe("");

  const bindingsHtml = renderToStaticMarkup(
    <AuthorizedPluginSecretsList
      bindings={[{ serverKey: "my-plugin/api", reference: "op://Agents/MyService/api_key" }]}
      busy={false}
      onRevoke={() => {}}
    />,
  );
  expect(bindingsHtml).toContain("Authorized plugin secrets");
  expect(bindingsHtml).toContain("my-plugin/api");
  expect(bindingsHtml).toContain("op://Agents/MyService/api_key");
  expect(bindingsHtml).toContain("Revoke");

  const css = await Bun.file(new URL("./onepassword-panel.css", import.meta.url)).text();
  expect(css).toContain("color-scheme: light dark");
  expect(css).toContain("var(--t3-foreground)");
  expect(css).toContain("var(--t3-grouped-card)");
  expect(css).toContain("var(--t3-input)");
  expect(css).toContain("var(--t3-danger)");
  // Never hardcode hex/rgb colors inside onepassword-panel.css — keep everything driven by theme.css tokens.
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\(/);
  expect(css).toContain("white-space: normal");

  const glassCss = await Bun.file(new URL("./glass.css", import.meta.url)).text();
  expect(glassCss).toContain(".onepassword-panel");
  expect(glassCss).toContain('[data-panel="onepassword"]');

  const desktopHtml = await Bun.file(
    new URL("../../../apps/desktop/renderer.html", import.meta.url),
  ).text();
  expect(desktopHtml).toContain("data-open-onepassword");
});
