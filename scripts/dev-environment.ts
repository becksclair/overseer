import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

const WORKTREE_PORT_BASE = 20_000;
const WORKTREE_PORT_SPAN = 30_000;
const SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const INHERITED_PERSONAL_MEMORY_VAR =
  /^(?:OVERSEER_HINDSIGHT_(?!DEV_)|HINDSIGHT_|COLLECTIVE_CAPTURE|T3_CAPTURE)/iu;

/**
 * Inherited personal/production memory and external-capture variables that local dev helpers
 * must drop. Explicit isolated `OVERSEER_HINDSIGHT_DEV_*` settings stay allowed.
 */
export function inheritedPersonalMemoryVariables(environment: NodeJS.ProcessEnv): string[] {
  return Object.keys(environment)
    .filter((name) => SHELL_IDENTIFIER.test(name) && INHERITED_PERSONAL_MEMORY_VAR.test(name))
    .toSorted();
}

export interface DevelopmentEnvironment {
  OVERSEER_CONTROL_TOKEN: string;
  OVERSEER_CONTROL_URL: string;
  OVERSEER_DATABASE: string;
  OVERSEER_DESKTOP_DEV_PORT: string;
  OVERSEER_DESKTOP_DEV_URL: string;
  OVERSEER_FIREWORKS_SERVICE_TIER: string;
  OVERSEER_PORT: string;
  OVERSEER_PROJECT_DIR: string;
}

function checkoutHash(root: string) {
  return createHash("sha256").update(root).digest();
}

export function defaultDevelopmentPort(root: string, mainCheckoutRoot: string) {
  if (root === mainCheckoutRoot) return 8787;
  return WORKTREE_PORT_BASE + (checkoutHash(root).readUInt32BE(0) % WORKTREE_PORT_SPAN);
}

export function resolveDevelopmentEnvironment(
  root: string,
  mainCheckoutRoot: string,
  environment: NodeJS.ProcessEnv,
): DevelopmentEnvironment {
  const port = environment.OVERSEER_PORT ?? String(defaultDevelopmentPort(root, mainCheckoutRoot));
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    throw new Error(`OVERSEER_PORT must be an integer from 1 through 65535; received ${port}`);
  }

  const token =
    environment.OVERSEER_CONTROL_TOKEN ??
    createHash("sha256").update("overseer-development-control\0").update(root).digest("hex");
  const desktopPort =
    environment.OVERSEER_DESKTOP_DEV_PORT ??
    String(root === mainCheckoutRoot ? 5173 : defaultDevelopmentPort(`${root}\0desktop`, ""));
  if (!/^\d+$/.test(desktopPort) || Number(desktopPort) < 1 || Number(desktopPort) > 65_535) {
    throw new Error(
      `OVERSEER_DESKTOP_DEV_PORT must be an integer from 1 through 65535; received ${desktopPort}`,
    );
  }

  const controlUrl = environment.OVERSEER_CONTROL_URL ?? `ws://127.0.0.1:${port}/v1/control`;
  const parsedControlUrl = new URL(controlUrl);
  if (
    parsedControlUrl.protocol !== "ws:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(parsedControlUrl.hostname) ||
    parsedControlUrl.pathname !== "/v1/control" ||
    parsedControlUrl.username ||
    parsedControlUrl.password ||
    parsedControlUrl.search ||
    parsedControlUrl.hash
  ) {
    throw new Error("development OVERSEER_CONTROL_URL must be a canonical loopback ws URL");
  }

  return {
    OVERSEER_CONTROL_TOKEN: token,
    OVERSEER_CONTROL_URL: parsedControlUrl.toString(),
    OVERSEER_DATABASE: environment.OVERSEER_DATABASE ?? resolve(root, ".overseer/overseer.sqlite"),
    OVERSEER_DESKTOP_DEV_PORT: desktopPort,
    OVERSEER_DESKTOP_DEV_URL:
      environment.OVERSEER_DESKTOP_DEV_URL ?? `http://127.0.0.1:${desktopPort}`,
    OVERSEER_FIREWORKS_SERVICE_TIER: environment.OVERSEER_FIREWORKS_SERVICE_TIER || "priority",
    OVERSEER_PORT: port,
    OVERSEER_PROJECT_DIR: root,
  };
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

if (import.meta.main) {
  const root = realpathSync(process.env.MISE_PROJECT_ROOT ?? process.cwd());
  const commonGitDirectory = realpathSync(
    Bun.spawnSync(["git", "-C", root, "rev-parse", "--git-common-dir"]).stdout.toString().trim(),
  );
  for (const name of inheritedPersonalMemoryVariables(process.env)) {
    console.log(`unset ${name}`);
  }
  const values = resolveDevelopmentEnvironment(root, dirname(commonGitDirectory), process.env);
  for (const [name, value] of Object.entries(values)) {
    console.log(`export ${name}=${shellQuote(value)}`);
  }
}
