import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { timingSafeEqual } from "node:crypto";
import {
  connectOpenCodeOperator,
  stableOperatorTarget,
  type OperatorProfile,
} from "@overseer/opencode-operator";
import { createOperatorRuntime } from "./runtime.ts";

type OperatorState = { sessionID: string };

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function operatorProfile(): OperatorProfile {
  const profile = process.env.OVERSEER_OPERATOR_PROFILE ?? "development";
  if (profile !== "development" && profile !== "release")
    throw new Error("OVERSEER_OPERATOR_PROFILE must be development or release");
  return profile;
}

function bearerMatches(request: Request, expected: string): boolean {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const actualBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export async function main(): Promise<void> {
  const directory = process.env.OVERSEER_PROJECT_DIR ?? "/home/bex/projects/overseer";
  const statePath = process.env.OVERSEER_OPERATOR_STATE ?? `${directory}/.overseer/operator.json`;
  const operatorState = (await Bun.file(statePath).json()) as OperatorState;
  if (!operatorState.sessionID) throw new Error("Persisted operator session ID is missing");

  const operator = await connectOpenCodeOperator(
    process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595",
    stableOperatorTarget(directory, operatorState.sessionID, operatorProfile()),
  );
  const ledgerPath = process.env.OVERSEER_DATABASE ?? `${directory}/.overseer/overseer.sqlite`;
  await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const token = required("OVERSEER_CONTROL_TOKEN");
  const runtime = await createOperatorRuntime({
    operator,
    ledgerPath,
    hostname: process.env.OVERSEER_HOST ?? "127.0.0.1",
    port: Number(process.env.OVERSEER_PORT ?? "8787"),
    authenticate: (request) => bearerMatches(request, token),
    onError: () => console.error("overseerd background operation failed"),
  });

  console.log(`overseerd listening on ${runtime.server.hostname}:${runtime.port}`);
  const stop = async () => {
    await runtime.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (import.meta.main) await main();
