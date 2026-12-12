/** A startup problem the operator can fix; reported as one plain line instead of a stack trace. */
export class StartupError extends Error {}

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
