/** Somebody writes to the owner, and she considers it on a scripted model. */
import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { z } from "zod";
import type { ObjectiveBrain } from "./objective-runner.ts";
import { FakeOperator, OPERATOR_MODEL } from "./runtime-fixture.ts";

export const dm = { chat_id: "friend", chat_kind: "direct", kinds: ["message"] };
export const now = () => new Date().toISOString();
export const message = (id: string) => ({
  id,
  chat_id: "friend",
  from_me: false,
  kind: "text",
  text: "Lunch? " + id,
  time: now(),
});

/** What a runtime needs for wakes, where the test decides what she makes of each one. */
export function fixture(events?: FakeOperator["events"]) {
  const turns: { operator: FakeOperator; tools: OperatorToolBinding }[] = [];
  const discarded: string[] = [];
  const prompts: string[] = [];
  const messageBrain: ObjectiveBrain = {
    brain: {
      async createEphemeral(id, _model, prompt) {
        prompts.push(prompt);
        const operator = new FakeOperator(id);
        if (events) operator.events = events;
        const dispatch = operator.dispatch.bind(operator);
        operator.dispatch = async (action, context) => {
          turns.push({ operator, tools: context!.tools! });
          return dispatch(action, context);
        };
        return operator;
      },
      async discard(operator) {
        discarded.push(operator.target.threadId);
      },
    },
    model: () => OPERATOR_MODEL,
    web: () => ({
      tools: [{ name: "send", description: "A write", inputSchema: z.object({}) }],
      async invoke() {
        throw Error("A write reached dispatch");
      },
    }),
  };
  let id = "first";
  const whatsappRead = async (tool: string) => {
    const chat = { id: "friend", kind: "direct", name: "Ilo" };
    return tool === "search_messages" ? { chats: [chat], messages: [message(id)] } : { chats: [] };
  };
  const options = { messageBrain, whatsappRead };
  /** Ends a wake with a message to the owner or without one, and says what the message drew on. */
  const finish = async (index: number, text?: string, sources?: Sources) => {
    const { operator, tools } = turns[index]!;
    const decided = await tools.invoke(
      "write_to_owner",
      { reason: "Observed", ...(text && { message: text }) },
      { toolCallId: "end", ...(sources && { sources }) },
    );
    operator.emit({ kind: "completed", threadId: operator.target.threadId, eventId: "done" });
    await until(() => discarded.includes(operator.target.threadId));
    return decided;
  };
  return {
    options,
    turns,
    finish,
    discarded,
    prompts,
    next: (value: string) => {
      id = value;
    },
  };
}
