import {
  resolveDesktopControlRoute,
  SAGA_INTEGRATION_OPT_IN,
} from "../apps/desktop/src/control-routing";

if (process.env.OVERSEER_SAGA_INTEGRATION_READ_ONLY !== SAGA_INTEGRATION_OPT_IN) {
  throw new Error(`OVERSEER_SAGA_INTEGRATION_READ_ONLY must equal ${SAGA_INTEGRATION_OPT_IN}`);
}
resolveDesktopControlRoute(false, process.env);

const test = Bun.spawn(["bun", "test", "apps/desktop/src/saga-read-only.integration.test.ts"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: { ...process.env, OVERSEER_SAGA_INTEGRATION_RUNNER: "1" },
  stdout: "inherit",
  stderr: "inherit",
});
process.exitCode = await test.exited;
