/** A startup problem the operator can fix; reported as one plain line instead of a stack trace. */
export class StartupError extends Error {}

export function phoneErrandVault(environment: NodeJS.ProcessEnv) {
  const general = environment.OVERSEER_OBSIDIAN_VAULT_ROOT;
  const scoped = environment.OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE
    ? undefined
    : environment.OVERSEER_PHONE_ERRAND_VAULT_ROOT;
  return { root: general || scoped, privateOnly: !general && Boolean(scoped) };
}

/**
 * The vault of the owner's Personal Reference note, which calls read contact details from. Any vault
 * that is configured will do, so that an installation without the general one does not lose the note.
 */
export function personalReferenceVault(environment: NodeJS.ProcessEnv) {
  const ambient = environment.OVERSEER_SELFTEST_PHONE_TOOLS_FIXTURE
    ? undefined
    : environment.OVERSEER_AMBIENT_VAULT_ROOT;
  return phoneErrandVault(environment).root || ambient || undefined;
}

export type ControlListener = {
  hostname: "127.0.0.1";
  port: number;
};

export function controlListener(environment: NodeJS.ProcessEnv): ControlListener {
  const hostname = environment.OVERSEER_HOST ?? "127.0.0.1";
  if (hostname !== "127.0.0.1")
    throw new Error("OVERSEER_HOST must be 127.0.0.1; overseerd is loopback-only");

  const rawPort = environment.OVERSEER_PORT ?? "8787";
  if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65_535)
    throw new Error(`OVERSEER_PORT must be an integer from 1 through 65535; received ${rawPort}`);

  return { hostname, port: Number(rawPort) };
}
