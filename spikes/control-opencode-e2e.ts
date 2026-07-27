const url = process.env.OVERSEER_CONTROL_URL ?? "ws://127.0.0.1:8787/v1/control";
const token = process.env.OVERSEER_CONTROL_TOKEN;
if (!token) throw new Error("OVERSEER_CONTROL_TOKEN is required");
const deadline = Date.now() + 90_000;

const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
const messages: Array<Record<string, any>> = [];
let wake: (() => void) | undefined;
socket.addEventListener("message", (event) => {
  messages.push(JSON.parse(String(event.data)) as Record<string, any>);
  wake?.();
  wake = undefined;
});

async function next(): Promise<Record<string, any>> {
  while (messages.length === 0) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for overseerd");
    await Promise.race([
      new Promise<void>((resolve) => {
        wake = resolve;
      }),
      Bun.sleep(100),
    ]);
  }
  return messages.shift()!;
}

await new Promise<void>((resolve, reject) => {
  socket.addEventListener("open", () => resolve(), { once: true });
  socket.addEventListener("error", () => reject(new Error("Unable to connect to overseerd")), {
    once: true,
  });
});

const sessionId = `validation-${crypto.randomUUID()}`;
socket.send(JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop" }));
let epoch: number | undefined;
while (epoch === undefined) {
  const message = await next();
  if (message.type === "session") epoch = message.connectionEpoch as number;
}

const commandId = crypto.randomUUID();
socket.send(
  JSON.stringify({
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch: epoch,
    eventId: crypto.randomUUID(),
    commandId,
    taskId: `task-${commandId}`,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type: "TaskSteer",
    payload: {
      instruction: "Reply with exactly OVERSEER_RUNTIME_READY. Do not call tools.",
    },
  }),
);

const eventTypes: string[] = [];
let response = "";
let completed = false;
while (!completed) {
  const message = await next();
  if (message.type === "error") throw new Error(String(message.error?.message ?? "Control error"));
  if (message.type !== "event") continue;
  eventTypes.push(String(message.event.type));
  if (message.event.type === "AssistantTurnFinal") response = String(message.event.payload.text);
  if (message.event.type === "TaskFailed")
    throw new Error(String(message.event.payload.message ?? "Operator task failed"));
  completed = message.event.type === "TaskCompleted";
}
socket.close();

const pass = response.trim() === "OVERSEER_RUNTIME_READY";
console.log(JSON.stringify({ pass, eventTypes, response }, null, 2));
if (!pass) process.exitCode = 1;
