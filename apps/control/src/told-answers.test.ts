import { expect, spyOn, test } from "bun:test";
import type { OperatorContract } from "@overseer/operator-contract";
import { AFTER_CALL_LIMIT_MS } from "./call-episodes.ts";
import { judgeToldAnswers } from "./told-answers.ts";

const TURNS = [
  { role: "user" as const, text: "Which ferry should I take?" },
  { role: "assistant" as const, text: "The nine o'clock one, for forty pounds." },
];
const FERRY = {
  id: "ferry",
  request: "Find a ferry",
  text: "The nine o'clock ferry.\n\nIt costs £40.",
};
const DOGS = { id: "dogs", text: "Dogs travel free." };

/** The verdicts, and what was asked, when the Brain answers each prompt with `reply`. */
async function judge(
  reply: (prompt: string) => unknown,
  over: Partial<Parameters<typeof judgeToldAnswers>[0]> = {},
) {
  const asked: { system: string; prompt: string }[] = [];
  const told = await judgeToldAnswers({
    brain: {
      async createEphemeral(_id, _model, system) {
        let prompt = "";
        return {
          async events() {
            return (async function* () {
              const text = reply(prompt);
              yield {
                kind: "assistant-text",
                text: typeof text === "string" ? text : JSON.stringify(text),
              };
              yield { kind: "completed" };
            })();
          },
          async dispatch({ text }: { text: string }) {
            prompt = text;
            asked.push({ system, prompt });
            return { kind: "accepted" };
          },
        } as unknown as OperatorContract;
      },
      async discard() {},
    },
    model: { instanceId: "brain", model: "test", options: [] },
    turns: TURNS,
    answers: [FERRY, DOGS],
    mayAsk: () => true,
    signal: new AbortController().signal,
    ...over,
  });
  return { told, asked };
}

test("each answer is judged on its own, whole, against what was said", async () => {
  const { told, asked } = await judge((prompt) => ({ missing: "", told: prompt.includes("£40") }));
  expect(told).toEqual({ ferry: true, dogs: false });
  expect(asked).toHaveLength(2);
  for (const { system, prompt } of asked) {
    expect(system).toContain("Kate received an answer in writing");
    expect(prompt).toContain("Bex: Which ferry should I take?\nKate: The nine o'clock one,");
  }
  expect(asked[0]!.prompt).toContain(
    "\nRequest: Find a ferry\nAnswer: The nine o'clock ferry.\n\nIt costs £40.\n",
  );
  expect(asked[1]!.prompt).not.toContain("Request:");
});

test("a reply that is no clear verdict gives none, and costs no other answer its own", async () => {
  for (const unclear of ["She did.", "", {}, { told: "yes" }, [{ told: true }]])
    expect(
      (await judge((prompt) => (prompt.includes("Dogs") ? unclear : { told: true }))).told,
    ).toEqual({ ferry: true });
  const { told } = await judge((prompt) => {
    if (prompt.includes("Dogs")) throw new Error("offline");
    return { told: false };
  });
  expect(told).toEqual({ ferry: false });
});

test("a judge has as long as the writer of the brief, which goes by its verdicts", async () => {
  const limits: number[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    limits.push(ms);
    return new AbortController().signal;
  });
  try {
    await judge(() => ({ told: true }));
    expect(limits).toEqual([AFTER_CALL_LIMIT_MS]);
  } finally {
    timeout.mockRestore();
  }
});

test("no answer is sent that no model may read, and none once the call may not be read", async () => {
  const secret = { id: "secret", text: "[REDACTED_PASSPHRASE]" };
  const { told, asked } = await judge(() => ({ told: true }), { answers: [secret, DOGS] });
  expect(asked.some(({ prompt }) => prompt.includes(secret.text))).toBe(false);
  expect(told).toEqual({ dogs: true });

  const cleared = await judge(() => ({ told: true }), { mayAsk: () => false });
  expect(cleared).toEqual({ told: {}, asked: [] });
});

test("a call in Spanish is judged in Spanish", async () => {
  const { asked } = await judge(() => ({ told: true }), { locale: "es-ES", answers: [FERRY] });
  expect(asked[0]!.system).toContain("Marta recibió por escrito una respuesta");
  expect(asked[0]!.prompt).toContain("\nEncargo: Find a ferry\nRespuesta: The nine");
});
