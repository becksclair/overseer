import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  installFromMarketplace,
  installFullPluginPackage,
  PluginMarketplaceError,
  uninstallFullPluginPackage,
} from "./plugin-marketplace.ts";
import { pluginPermissionTierSchema } from "./plugin-state-store.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { overseerLedgerPath } from "./project-directory.ts";

const installUsage =
  "Usage: overseerd plugins install SOURCE [--replace] [--disabled] [--permission ask|allow_low_risk|full_access] [--root DIRECTORY]\n" +
  "Usage: overseerd plugins install --marketplace ID PLUGIN [--replace] [--disabled] [--permission ask|allow_low_risk|full_access] [--root DIRECTORY]";

const uninstallUsage = "Usage: overseerd plugins uninstall PLUGIN [--root DIRECTORY]";

export async function pluginInstallCommand(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(installUsage);
    return;
  }
  const { Ledger } = await import("./ledger.ts");
  let ledger: InstanceType<typeof Ledger> | undefined;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args,
        allowPositionals: true,
        options: {
          marketplace: { type: "string" },
          permission: { type: "string" },
          root: { type: "string" },
          replace: { type: "boolean", default: false },
          disabled: { type: "boolean", default: false },
        },
      });
    } catch {
      throw new PluginMarketplaceError(installUsage);
    }

    const permissionTier = parsed.values.permission
      ? pluginPermissionTierSchema.safeParse(parsed.values.permission).data
      : undefined;
    if (parsed.values.permission && !permissionTier) {
      throw new PluginMarketplaceError(
        `Invalid permission tier "${parsed.values.permission}". Expected ask, allow_low_risk, or full_access.`,
      );
    }
    if (parsed.positionals.length !== 1 || !parsed.positionals[0]?.trim()) {
      throw new PluginMarketplaceError(installUsage);
    }

    const databasePath = await overseerLedgerPath(process.env, false);
    ledger = new Ledger(databasePath);
    const stateDirectory = join(dirname(databasePath), "plugin-state");
    const grants = new PortableMcpGrants(ledger.database);
    const common = {
      pluginsRoot: parsed.values.root,
      stateDirectory,
      stateStore: ledger.plugins,
      grants,
      enable: !parsed.values.disabled,
      permissionTier,
      replace: parsed.values.replace,
    };

    const result = parsed.values.marketplace
      ? await (async () => {
          const marketplace = ledger!.plugins.getMarketplace(parsed.values.marketplace!);
          if (!marketplace) {
            throw new PluginMarketplaceError(`Unknown marketplace "${parsed.values.marketplace}".`);
          }
          return installFromMarketplace(
            marketplace.id,
            marketplace.url,
            parsed.positionals[0]!,
            common,
          );
        })()
      : await installFullPluginPackage(parsed.positionals[0]!, common);

    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    const message =
      error instanceof PluginMarketplaceError
        ? error.message
        : `Plugin install failed: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`overseerd plugins install: ${message}`);
    process.exitCode = 1;
  } finally {
    ledger?.close();
  }
}

export async function pluginUninstallCommand(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(uninstallUsage);
    return;
  }
  const { Ledger } = await import("./ledger.ts");
  let ledger: InstanceType<typeof Ledger> | undefined;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args,
        allowPositionals: true,
        options: { root: { type: "string" } },
      });
    } catch {
      throw new PluginMarketplaceError(uninstallUsage);
    }
    const [plugin, ...rest] = parsed.positionals;
    if (!plugin?.trim() || rest.length > 0) {
      throw new PluginMarketplaceError(uninstallUsage);
    }

    const databasePath = await overseerLedgerPath(process.env, false);
    ledger = new Ledger(databasePath);
    const stateDirectory = join(dirname(databasePath), "plugin-state");
    const result = await uninstallFullPluginPackage(plugin, {
      pluginsRoot: parsed.values.root,
      stateDirectory,
      stateStore: ledger.plugins,
      grants: new PortableMcpGrants(ledger.database),
    });
    console.log(JSON.stringify({ plugin, ...result }, null, 2));
  } catch (error) {
    const message =
      error instanceof PluginMarketplaceError
        ? error.message
        : `Plugin uninstall failed: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`overseerd plugins uninstall: ${message}`);
    process.exitCode = 1;
  } finally {
    ledger?.close();
  }
}
