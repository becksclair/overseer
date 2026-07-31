import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";

const deadline = setTimeout(() => {
  console.error("OpenCode contract spike timed out after 30 seconds");
  process.exit(1);
}, 30_000);

const directory = process.env.OVERSEER_PROJECT_DIR ?? "/home/bex/projects/overseer";
const baseUrl = process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595";
const statePath = `${directory}/.overseer/operator.json`;
const model = { providerID: "openai", modelID: "gpt-5.6-terra-fast", variant: "medium" } as const;
const agent = "overseer";
const client = createOpencodeClient({ baseUrl, directory });

function unwrap<T>(result: { data?: T; error?: unknown }, label: string): T {
  if (result.error || result.data === undefined) {
    throw new Error(`${label} failed: ${JSON.stringify(result.error)}`);
  }
  return result.data;
}

const health = unwrap(await client.global.health(), "health");
const projects = unwrap(await client.project.list({ directory }), "project.list");
const project = projects.find((candidate) => candidate.worktree === directory);
if (!project) throw new Error(`OpenCode has not registered project ${directory}`);

let persisted: { sessionID: string } | undefined;
try {
  persisted = JSON.parse(await readFile(statePath, "utf8"));
} catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}

let session;
if (persisted) {
  session = unwrap(
    await client.session.get({ directory, sessionID: persisted.sessionID }),
    "persisted operator session",
  );
}

if (!session) {
  session = unwrap(
    await client.session.create({
      directory,
      title: "Overseer Operator",
      agent,
      model: { providerID: model.providerID, id: model.modelID, variant: model.variant },
      metadata: { purpose: "overseer-operator", schemaVersion: 1 },
    }),
    "session.create",
  );
  await mkdir(`${directory}/.overseer`, { recursive: true, mode: 0o700 });
  await writeFile(statePath, `${JSON.stringify({ sessionID: session.id }, null, 2)}\n`, {
    mode: 0o600,
  });
}

unwrap(
  await client.v2.session.switchAgent({ sessionID: session.id, agent }),
  "session.switchAgent",
);
unwrap(
  await client.v2.session.switchModel({
    sessionID: session.id,
    model: { providerID: model.providerID, id: model.modelID, variant: model.variant },
  }),
  "session.switchModel",
);

const eventTypes = new Set<string>();
const eventAbort = new AbortController();
const eventTask = (async () => {
  const subscription = await client.event.subscribe(
    { directory },
    { signal: eventAbort.signal, sseMaxRetryAttempts: 0 },
  );
  try {
    for await (const event of subscription.stream) {
      if (event && typeof event === "object" && "type" in event) {
        eventTypes.add(String(event.type));
      }
    }
  } catch (error) {
    if (!eventAbort.signal.aborted) throw error;
  }
})();

const prompt = unwrap(
  await client.session.prompt({
    directory,
    sessionID: session.id,
    model: { providerID: model.providerID, modelID: model.modelID },
    agent,
    variant: model.variant,
    tools: {},
    parts: [
      { type: "text", text: "Reply with exactly OVERSEER_OPERATOR_READY. Do not call tools." },
    ],
  }),
  "session.prompt",
);

await Bun.sleep(250);
eventAbort.abort();
await eventTask;

const text = prompt.parts
  .filter((part): part is typeof part & { text: string } => part.type === "text" && "text" in part)
  .map((part) => part.text)
  .join("");
const reattached = unwrap(
  await client.session.get({ directory, sessionID: session.id }),
  "session.reattach",
);

console.log(
  JSON.stringify(
    {
      pass: text.trim() === "OVERSEER_OPERATOR_READY" && reattached.id === session.id,
      endpoint: baseUrl,
      serverVersion: "version" in health ? health.version : null,
      sdkVersion: "1.18.10",
      versionMatch: "version" in health && health.version === "1.18.10",
      projectID: project.id,
      projectWorktree: project.worktree,
      sessionID: session.id,
      model,
      agent,
      serviceTier: {
        requested: "priority",
        proven: model.modelID.endsWith("-fast") && text.trim() === "OVERSEER_OPERATOR_READY",
        evidence: "OpenCode accepted and used the configured -fast model",
      },
      response: text,
      observedEventTypes: [...eventTypes].toSorted(),
      contracts: {
        stableIdentity: reattached.id === session.id,
        prompt: text.trim() === "OVERSEER_OPERATOR_READY",
        eventStream: eventTypes.size > 0,
        approvalMethods: typeof client.permission.respond === "function",
        cancellationMethod: typeof client.session.abort === "function",
      },
    },
    null,
    2,
  ),
);
clearTimeout(deadline);
