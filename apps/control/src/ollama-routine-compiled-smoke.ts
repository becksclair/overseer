/**
 * Entry point compiled by `ollama-routine-compiled.test.ts` with overseerd's `bun build --compile`
 * flags. Opens the ledger at `ROUTINE_LEDGER` and, on the real routine runner, either drains its
 * claimed Ollama run until the run leaves `running` (`run`) or reconciles once (`reconcile`), then
 * prints `RESULT {json}`. The manager reaches only `OLLAMA_BASE_URL` and reads its key only from
 * `OLLAMA_CREDENTIALS`. Test support only; the daemon never imports it.
 */
import { OllamaCloudChildManager } from "@overseer/brain-operator";
import { GIVE_UP_MS } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { ollamaRoutineExecutor } from "./ollama-routine-executor.ts";
import { currentOwner } from "./routine-transcripts.ts";

const mode = process.argv[2];
if (mode !== "run" && mode !== "reconcile") throw new Error("Usage: run|reconcile");

const ledger = new Ledger(process.env.ROUTINE_LEDGER!);
const credentialsFile = process.env.OLLAMA_CREDENTIALS || undefined;
const manager = new OllamaCloudChildManager({
  ...(credentialsFile && { credentialsFile }),
  baseUrl: process.env.OLLAMA_BASE_URL!,
  routineTranscripts: ledger.routineTranscripts.transcripts,
});
const owner = currentOwner();
const executor = ollamaRoutineExecutor({
  manager,
  model: {
    instanceId: "ollama-cloud",
    model: "glm-5.3",
    options: [{ id: "reasoningEffort", value: "high" }],
  },
  database: ledger.database,
  transcripts: ledger.routineTranscripts,
  owner,
});
const runner = ledger.reminders.routineRunner({ ollama: executor }, { owner });
const execution = () =>
  ledger.database
    .query<{ state: string; error: string | null }, []>(
      "SELECT state, error FROM routine_executions",
    )
    .get()!;

if (mode === "reconcile") {
  await runner.reconcile();
} else {
  runner.drain();
  const deadline = Date.now() + GIVE_UP_MS;
  while (["claimed", "starting", "running"].includes(execution().state)) {
    if (Date.now() > deadline) throw new Error("The routine run did not settle");
    await Bun.sleep(5);
  }
}
await runner.stop();
await manager.close();
const result = execution();
ledger.close();
console.log(`RESULT ${JSON.stringify(result)}`);
