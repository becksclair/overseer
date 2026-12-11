import { Ledger } from "../../apps/control/src/ledger";
import { createControlService } from "../../apps/control/src/service";

const [database, marker] = process.argv.slice(2);
const token = process.env.OVERSEER_CONTROL_TOKEN;
if (!database || !marker || !token) throw new Error("Missing QA ledger, marker or fixture token");
const ledger = new Ledger(database);
ledger.startSessionConnection(marker, "openai", "desktop");
const service = createControlService({
  hostname: "127.0.0.1",
  port: 0,
  ledger,
  authenticate: (request) => request.headers.get("authorization") === `Bearer ${token}`,
});
console.log(JSON.stringify({ port: service.port }));
process.once("SIGTERM", async () => {
  await service.close();
  ledger.close();
  process.exit(0);
});
