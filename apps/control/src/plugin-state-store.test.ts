import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import {
  DEFAULT_MARKETPLACE_ID,
  DEFAULT_MARKETPLACE_URL,
  type CachedMcpTool,
} from "./plugin-state-store.ts";

function withLedger() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-plugin-state-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  return {
    ledger,
    [Symbol.dispose]() {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("schema 58 seeds Heliasar marketplace and protects builtin entry from deletion", () => {
  using ctx = withLedger();
  const marketplaces = ctx.ledger.plugins.listMarketplaces();
  expect(marketplaces).toEqual([
    {
      id: DEFAULT_MARKETPLACE_ID,
      name: "Heliasar",
      url: DEFAULT_MARKETPLACE_URL,
      builtin: true,
      cachedCatalogJson: null,
      refreshedAt: null,
      checkedAt: null,
      checkError: null,
    },
  ]);

  expect(ctx.ledger.plugins.removeMarketplace(DEFAULT_MARKETPLACE_ID)).toBe(false);
  expect(() =>
    ctx.ledger.plugins.upsertMarketplace({
      id: DEFAULT_MARKETPLACE_ID,
      name: "Hijack",
      url: "https://evil.example.test",
    }),
  ).toThrow("cannot be overwritten");
  expect(ctx.ledger.plugins.getMarketplace(DEFAULT_MARKETPLACE_ID)?.url).toBe(
    DEFAULT_MARKETPLACE_URL,
  );

  const custom = ctx.ledger.plugins.upsertMarketplace({
    id: "local-dev",
    name: "Local Dev",
    url: "/tmp/local-marketplace",
  });
  expect(custom.builtin).toBe(false);
  ctx.ledger.plugins.saveMarketplaceCatalog("local-dev", '{"name":"local","plugins":[]}');
  expect(ctx.ledger.plugins.getMarketplace("local-dev")?.cachedCatalogJson).toBe(
    '{"name":"local","plugins":[]}',
  );
  // Changing marketplace URL invalidates stale cached catalog.
  ctx.ledger.plugins.upsertMarketplace({
    id: "local-dev",
    name: "Local Dev 2",
    url: "/tmp/local-marketplace-2",
  });
  expect(ctx.ledger.plugins.getMarketplace("local-dev")?.cachedCatalogJson).toBeNull();
  expect(ctx.ledger.plugins.removeMarketplace("local-dev")).toBe(true);
  expect(ctx.ledger.plugins.getMarketplace("local-dev")).toBeUndefined();
});

test("tracks installations, permission tiers, cached tool catalogs, and deterministic fingerprints", () => {
  using ctx = withLedger();
  const store = ctx.ledger.plugins;
  const emptyFingerprint = store.stateFingerprint();

  const installed = store.upsertInstallation({
    plugin: "sky-bifrost-mcp",
    enabled: true,
    permissionTier: "allow_low_risk",
    source: {
      kind: "marketplace",
      marketplaceId: "heliasar",
      plugin: "sky-bifrost-mcp",
      url: DEFAULT_MARKETPLACE_URL,
    },
  });
  expect(installed.enabled).toBe(true);
  expect(installed.permissionTier).toBe("allow_low_risk");
  expect(installed.source).toEqual({
    kind: "marketplace",
    marketplaceId: "heliasar",
    plugin: "sky-bifrost-mcp",
    url: DEFAULT_MARKETPLACE_URL,
  });

  const enabledFingerprint = store.stateFingerprint();
  expect(enabledFingerprint).not.toBe(emptyFingerprint);

  const upgraded = store.setPermissionTier("sky-bifrost-mcp", "full_access");
  expect(upgraded.permissionTier).toBe("full_access");
  expect(upgraded.enabled).toBe(true);
  expect(upgraded.source?.kind).toBe("marketplace");
  const tierFingerprint = store.stateFingerprint();
  expect(tierFingerprint).not.toBe(enabledFingerprint);

  const tools: CachedMcpTool[] = [
    {
      name: "now_playing",
      description: "Read current playback state.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    },
  ];
  store.saveCachedTools("sky-bifrost-mcp", "sky-bifrost", "rev-1", tools);
  const cached = store.getCachedTools("sky-bifrost-mcp", "sky-bifrost");
  expect(cached?.toolsRevision).toBe("rev-1");
  expect(cached?.tools).toEqual(tools);
  expect(store.stateFingerprint()).not.toBe(tierFingerprint);

  store.removeInstallation("sky-bifrost-mcp");
  expect(store.getInstallation("sky-bifrost-mcp")).toBeUndefined();
  expect(store.getCachedTools("sky-bifrost-mcp", "sky-bifrost")).toBeUndefined();
  expect(store.stateFingerprint()).toBe(emptyFingerprint);
});
