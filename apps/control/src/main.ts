import { parseArgs } from "node:util";
import projectPackage from "../../../package.json";
import { StartupError } from "./daemon-config.ts";

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--version") {
    console.log(`overseerd ${projectPackage.version}`);
    return;
  }
  if (args[0] === "display-webp") {
    const { encodeDisplayPng } = await import("./image-fit.ts");
    const webp = await encodeDisplayPng(Buffer.from(await Bun.stdin.bytes()));
    if (webp) await Bun.write(Bun.stdout, webp);
    return;
  }
  if (args[0] === "sky-cua-cleanup") {
    // Internal: a window capture starts this child to remove its screenshot if the daemon dies.
    const { skyCuaCleanupCommand } = await import("./sky-cua-client-cleanup.ts");
    await skyCuaCleanupCommand(args.slice(1));
    return;
  }
  if (args[0] === "onepassword" && args[1] === "check-wasm") {
    const { verifyOnePasswordWasmCore } = await import("./onepassword-sdk-loader.ts");
    const result = await verifyOnePasswordWasmCore();
    console.log(JSON.stringify(result));
    return;
  }
  if (args[0] === "memory") {
    const { hindsightMemoryCommand } = await import("./hindsight-memory-cli.ts");
    await hindsightMemoryCommand(args.slice(1));
    return;
  }
  if (args[0] === "plugins") {
    if (args[1] === "rule") {
      const { portableRuleCommand } = await import("./portable-rule.ts");
      await portableRuleCommand(args.slice(2));
      return;
    }
    if (args[1] === "import") {
      const { portablePluginImportCommand } = await import("./portable-plugin-import.ts");
      await portablePluginImportCommand(args.slice(2));
      return;
    }
    if (args[1] === "install") {
      const { pluginInstallCommand } = await import("./plugin-cli.ts");
      await pluginInstallCommand(args.slice(2));
      return;
    }
    if (args[1] === "uninstall") {
      const { pluginUninstallCommand } = await import("./plugin-cli.ts");
      await pluginUninstallCommand(args.slice(2));
      return;
    }
    if (args[1] === "desktop-commands") {
      const { desktopCommandsCommand } = await import("./portable-command-drafts.ts");
      await desktopCommandsCommand(args.slice(2));
      return;
    }
    if (args[1] === "mcp") {
      const { portableMcpCommand } = await import("./portable-mcp-cli.ts");
      await portableMcpCommand(args.slice(2));
      return;
    }
    const usage = "Usage: overseerd plugins list [--root DIRECTORY ...]";
    if (args[1] !== "list")
      throw new StartupError("Usage: overseerd plugins list|import|install|uninstall|rule|mcp");
    if (args.length === 3 && args[2] === "--help") {
      console.log(usage);
      return;
    }
    let roots: string[] | undefined;
    try {
      const { values } = parseArgs({
        args: args.slice(2),
        options: { root: { type: "string", multiple: true } },
      });
      roots = values.root;
      if (roots?.some((root) => !root.trim())) throw new Error(usage);
    } catch {
      throw new StartupError(usage);
    }
    const { discoverPortablePlugins } = await import("./portable-plugins.ts");
    console.log(JSON.stringify(await discoverPortablePlugins(roots), null, 2));
    return;
  }

  // Offline commands should work without loading the voice providers and operator runtime.
  const { runDaemon } = await import("./daemon.ts");
  await runDaemon(args);
}

if (import.meta.main)
  await main().catch(async (error: unknown) => {
    if (!(error instanceof StartupError)) {
      // Only a refused thread or project reaches here. An offline T3 is handled at startup.
      const { T3CredentialError, T3McpError } = await import("@overseer/t3-operator");
      if (!(error instanceof T3CredentialError || error instanceof T3McpError)) throw error;
    }
    console.error(`overseerd could not start: ${error.message}`);
    process.exit(1);
  });
