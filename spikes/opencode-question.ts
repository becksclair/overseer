import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";

const directory = process.env.OVERSEER_PROJECT_DIR ?? "/home/bex/projects/overseer";
const baseUrl = process.env.OVERSEER_OPENCODE_URL ?? "http://100.64.0.2:9595";
const client = createOpencodeClient({ baseUrl, directory });
const model = { providerID: "openai", modelID: "gpt-5.6-terra" } as const;

function unwrap<T>(result: { data?: T; error?: unknown }, label: string): T {
  if (result.error || result.data === undefined)
    throw new Error(`${label}: ${JSON.stringify(result.error)}`);
  return result.data;
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(100);
  }
  throw new Error("timed out waiting for OpenCode question state");
}

const session = unwrap(
  await client.session.create({
    directory,
    title: "Overseer question contract spike",
    agent: "overseer",
    model: { providerID: model.providerID, id: model.modelID, variant: "low" },
    metadata: { purpose: "overseer-disposable-question-spike" },
  }),
  "session.create",
);

try {
  unwrap(
    await client.session.promptAsync({
      directory,
      sessionID: session.id,
      model,
      agent: "overseer",
      variant: "low",
      parts: [
        {
          type: "text",
          text: "Use the question tool once. Ask which targets to include, offer Desktop and Android, allow multiple selections and a custom answer. After the answer, reply exactly QUESTION_CONTRACT_OK.",
        },
      ],
    }),
    "question prompt",
  );
  const request = await until(async () => {
    const questions = unwrap(await client.question.list({ directory }), "question.list");
    return questions.find((candidate) => candidate.sessionID === session.id);
  });
  const answers = [["Desktop", "Android", "Wear OS later"]];
  const acknowledged = unwrap(
    await client.question.reply({ directory, requestID: request.id, answers }),
    "question.reply",
  );
  await until(async () => {
    const status = unwrap(await client.session.status({ directory }), "session.status")[session.id];
    return !status || status.type === "idle" ? true : undefined;
  });
  const messages = unwrap(
    await client.session.messages({ directory, sessionID: session.id, limit: 10 }),
    "session.messages",
  );
  const completed = messages.some((message) =>
    message.parts.some(
      (part) => part.type === "text" && part.text.includes("QUESTION_CONTRACT_OK"),
    ),
  );
  console.log(
    JSON.stringify(
      {
        pass: acknowledged === true && completed,
        request: {
          questionCount: request.questions.length,
          questions: request.questions.map((question) => ({
            header: question.header,
            optionCount: question.options.length,
            multiple: question.multiple ?? false,
            custom: question.custom ?? false,
          })),
        },
        answerCount: answers.length,
        acknowledged,
        completed,
      },
      null,
      2,
    ),
  );
  if (!acknowledged || !completed) process.exitCode = 1;
} finally {
  await client.session.abort({ directory, sessionID: session.id });
  await client.session.delete({ directory, sessionID: session.id });
}
