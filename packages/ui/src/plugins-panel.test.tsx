import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PluginServerSecretReferences,
  PluginsPanel,
  prunePendingAuthUrls,
  shouldOpenPluginAuthUrlInBrowser,
  type PluginsPanelApi,
} from "./plugins-panel.tsx";

const noopApi: PluginsPanelApi = {
  list: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  install: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  uninstall: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  setEnabled: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  setPermission: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  startOAuth: async () => ({ plugin: "p", server: "s", alreadyAuthorized: true }),
  disconnectOAuth: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  upsertMarketplace: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  removeMarketplace: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  refreshMarketplace: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  allowLocalPaths: true,
};

test("PluginsPanel renders accessible structure and theme-aware CSS across light and dark modes", async () => {
  const html = renderToStaticMarkup(
    <PluginsPanel active={true} onBack={() => {}} api={noopApi} className="devices-panel" />,
  );
  expect(html).toContain('aria-labelledby="plugins-panel-title"');
  expect(html).toContain("Plugins");
  expect(html).toContain("Installed plugins");
  expect(html).toContain("Marketplaces");
  expect(html).toContain("Install directly");
  expect(html).toContain('placeholder="https://github.com/owner/plugin or /path/to/plugin"');

  const mobileHtml = renderToStaticMarkup(
    <PluginsPanel
      active={true}
      onBack={() => {}}
      api={{ ...noopApi, allowLocalPaths: false }}
      className="panel"
    />,
  );
  expect(mobileHtml).toContain('placeholder="https://github.com/owner/plugin"');
  expect(mobileHtml).not.toContain("/path/to/plugin");

  const css = await Bun.file(new URL("./plugins-panel.css", import.meta.url)).text();
  expect(css).toContain("color-scheme: light dark");
  expect(css).toContain("var(--t3-foreground)");
  expect(css).toContain("var(--t3-grouped-card)");
  expect(css).toContain("var(--t3-input)");
  expect(css).toContain("var(--t3-danger)");
  // Never hardcode hex/rgb colors inside plugins-panel.css — keep everything driven by theme.css tokens.
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\(/);
  expect(css).toContain("white-space: normal");
  expect(css).toContain(".plugin-secret-refs");
  expect(css).toContain(".plugin-secret-ref");

  const glassCss = await Bun.file(new URL("./glass.css", import.meta.url)).text();
  expect(glassCss).toContain(".plugins-panel");
  expect(glassCss).toContain('[data-panel="plugins"]');

  const androidHtml = await Bun.file(
    new URL("../../../apps/android/index.html", import.meta.url),
  ).text();
  expect(androidHtml).toContain('class="plugins-setting" id="plugins-setting"');
  expect(androidHtml).toContain("data-open-plugins");
});

const noopOpen = async () => {};

test("shouldOpenPluginAuthUrlInBrowser opens remote HTTPS callbacks everywhere and gates loopback on remote clients", () => {
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: false },
      "127.0.0.1",
    ),
  ).toBe(true);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: false },
      "svartal.stegosaurus-aeolian.ts.net",
    ),
  ).toBe(true);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "svartal.stegosaurus-aeolian.ts.net",
    ),
  ).toBe(true);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "127.0.0.1",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "localhost",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "LOCALHOST",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "127.0.1.1",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      undefined,
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser({ openAuthorizationUrl: noopOpen, isRemoteHost: true }, "::1"),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: undefined, isRemoteHost: false },
      "svartal.stegosaurus-aeolian.ts.net",
    ),
  ).toBe(false);
});

test("prunePendingAuthUrls drops completed, disconnected, and removed servers while retaining active connecting URLs", () => {
  const pending = {
    "oauth:bifrost:api": "https://auth.example.test/authorize?state=1",
    "oauth:media:api": "https://auth.example.test/authorize?state=2",
    "oauth:removed:api": "https://auth.example.test/authorize?state=3",
  };
  const next = prunePendingAuthUrls(pending, {
    fingerprint: "fp1",
    marketplaces: [],
    plugins: [
      {
        name: "bifrost",
        displayName: "Bifrost",
        description: "",
        enabled: true,
        permissionTier: "allow_low_risk",
        skills: [],
        managed: true,
        mcpServers: [
          { name: "api", type: "streamable-http", oauthStatus: "connecting", cachedToolCount: 0 },
        ],
      },
      {
        name: "media",
        displayName: "Media",
        description: "",
        enabled: true,
        permissionTier: "allow_low_risk",
        skills: [],
        managed: true,
        mcpServers: [
          { name: "api", type: "streamable-http", oauthStatus: "connected", cachedToolCount: 3 },
        ],
      },
    ],
  });
  expect(next).toEqual({
    "oauth:bifrost:api": "https://auth.example.test/authorize?state=1",
  });
  // When nothing needs pruning, returns the same object reference.
  expect(
    prunePendingAuthUrls(next, {
      fingerprint: "fp2",
      marketplaces: [],
      plugins: [
        {
          name: "bifrost",
          displayName: "Bifrost",
          description: "",
          enabled: true,
          permissionTier: "allow_low_risk",
          skills: [],
          managed: true,
          mcpServers: [
            { name: "api", type: "streamable-http", oauthStatus: "connecting", cachedToolCount: 0 },
          ],
        },
      ],
    }),
  ).toBe(next);
});

const noopIsBusy = () => false;
const noopToggleSecret = () => {};

test("PluginServerSecretReferences renders desktop Allow/Revoke buttons and mobile read-only approval badges", () => {
  const desktopHtml = renderToStaticMarkup(
    <PluginServerSecretReferences
      pluginName="fastmail"
      serverName="api"
      secretReferences={["op://Agents/Fastmail/allowed", "op://Agents/Fastmail/pending"]}
      allowedSecretReferences={["op://Agents/Fastmail/allowed"]}
      canManage={true}
      anyBusy={false}
      isBusy={noopIsBusy}
      onToggle={noopToggleSecret}
    />,
  );
  expect(desktopHtml).toContain("op://Agents/Fastmail/allowed");
  expect(desktopHtml).toContain("Allowed");
  expect(desktopHtml).toContain("Revoke");
  expect(desktopHtml).toContain("op://Agents/Fastmail/pending");
  expect(desktopHtml).toContain("Needs approval");
  expect(desktopHtml).toContain("Allow");

  const mobileHtml = renderToStaticMarkup(
    <PluginServerSecretReferences
      pluginName="fastmail"
      serverName="api"
      secretReferences={["op://Agents/Fastmail/pending"]}
      allowedSecretReferences={[]}
      canManage={false}
      anyBusy={false}
      isBusy={noopIsBusy}
      onToggle={noopToggleSecret}
    />,
  );
  expect(mobileHtml).toContain("Approve on desktop");
  expect(mobileHtml).not.toContain("<button");
});
