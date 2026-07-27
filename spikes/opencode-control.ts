import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";

const directory = process.env.OVERSEER_PROJECT_DIR ?? "/home/bex/projects/overseer";
const baseUrl = process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595";
const client = createOpencodeClient({ baseUrl, directory });
const model = { providerID: "openai", modelID: "gpt-5.6-terra-fast" } as const;

function unwrap<T>(result: { data?: T; error?: unknown }, label: string): T {
  if (result.error || result.data === undefined)
    throw new Error(`${label}: ${JSON.stringify(result.error)}`);
  return result.data;
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(100);
  }
  throw new Error("timed out waiting for OpenCode state");
}

const session = unwrap(
  await client.session.create({
    directory,
    title: "Overseer control contract spike",
    agent: "overseer",
    model: { providerID: model.providerID, id: model.modelID, variant: "medium" },
    metadata: { purpose: "overseer-disposable-control-spike" },
  }),
  "session.create",
);

const eventTypes: string[] = [];
const eventAbort = new AbortController();
const eventTask = (async () => {
  const subscription = await client.event.subscribe(
    { directory },
    { signal: eventAbort.signal, sseMaxRetryAttempts: 0 },
  );
  try {
    for await (const event of subscription.stream) {
      if (!event || typeof event !== "object" || !("type" in event) || !("properties" in event))
        continue;
      const properties = event.properties as { sessionID?: string };
      if (properties.sessionID === session.id) eventTypes.push(String(event.type));
    }
  } catch (error) {
    if (!eventAbort.signal.aborted) throw error;
  }
})();

async function pendingPermission() {
  const pending = unwrap(await client.permission.list({ directory }), "permission.list");
  return pending.find((item) => item.sessionID === session.id);
}

try {
  unwrap(
    await client.session.promptAsync({
      directory,
      sessionID: session.id,
      model,
      agent: "overseer",
      variant: "medium",
      parts: [
        { type: "text", text: "Use the bash tool to run pwd once. Do not use any other tool." },
      ],
    }),
    "approval prompt",
  );
  const rejectedRequest = await until(pendingPermission);
  const approvalEvidence = {
    received: true,
    permission: rejectedRequest.permission,
    patterns: rejectedRequest.patterns,
    metadata: rejectedRequest.metadata,
  };
  unwrap(
    await client.permission.reply({
      directory,
      requestID: rejectedRequest.id,
      reply: "reject",
      message: "Overseer spike rejection",
    }),
    "permission.reject",
  );
  await until(async () => {
    const status = unwrap(await client.session.status({ directory }), "session.status")[session.id];
    return !status || status.type === "idle" ? true : undefined;
  });

  unwrap(
    await client.session.promptAsync({
      directory,
      sessionID: session.id,
      model,
      agent: "overseer",
      variant: "medium",
      parts: [{ type: "text", text: "Use bash to run sleep 30 once, then reply DONE." }],
    }),
    "cancellation prompt",
  );
  const allowedRequest = await until(pendingPermission);
  unwrap(
    await client.permission.reply({
      directory,
      requestID: allowedRequest.id,
      reply: "once",
      message: "Overseer spike one-time approval",
    }),
    "permission.allowOnce",
  );
  await until(async () => {
    const status = unwrap(await client.session.status({ directory }), "session.status")[session.id];
    return status && status.type !== "idle" ? status : undefined;
  });
  const aborted = unwrap(
    await client.session.abort({ directory, sessionID: session.id }),
    "session.abort",
  );

  console.log(
    JSON.stringify(
      {
        pass: true,
        sessionID: session.id,
        eventTypes,
        approval: approvalEvidence,
        cancellation: { requested: true, acknowledged: aborted },
      },
      null,
      2,
    ),
  );
} finally {
  eventAbort.abort();
  await eventTask;
  await client.session.abort({ directory, sessionID: session.id });
  await client.session.delete({ directory, sessionID: session.id });
}
