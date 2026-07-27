import { describe, expect, test } from "bun:test";
import {
  OpenCodeOperator,
  OPERATOR_AGENT,
  OPERATOR_MODEL,
  OPERATOR_PROFILES,
  stableOperatorTarget,
  type OperatorEvent,
} from "./index.ts";

function fakeClient(events: unknown[] = []) {
  return {
    session: {
      get: async () => ({
        data: {
          id: "s1",
          directory: "/project",
          agent: OPERATOR_AGENT,
          model: {
            providerID: OPERATOR_MODEL.providerID,
            id: OPERATOR_MODEL.modelID,
            variant: OPERATOR_MODEL.variant,
          },
        },
      }),
      messages: async () => ({
        data: [
          {
            info: {
              role: "user",
              agent: OPERATOR_AGENT,
              model: { providerID: OPERATOR_MODEL.providerID, modelID: OPERATOR_MODEL.modelID },
            },
            parts: [],
          },
        ],
      }),
      promptAsync: async () => ({ data: undefined }),
      abort: async () => ({ data: undefined }),
    },
    permission: { reply: async () => ({ data: true }) },
    question: { reply: async () => ({ data: true }) },
    event: {
      subscribe: async () => ({
        stream: (async function* () {
          for (const event of events) yield event;
        })(),
      }),
    },
  } as any;
}

const target = stableOperatorTarget("/project", "s1");

describe("OpenCode operator", () => {
  test("selects development and release profiles explicitly", () => {
    expect(stableOperatorTarget("/project", "s1").model).toBe(OPERATOR_PROFILES.development);
    expect(stableOperatorTarget("/project", "s1", "release").model).toBe(OPERATOR_PROFILES.release);
  });
  test("binds an existing session and reconciles accepted commands", async () => {
    const operator = await OpenCodeOperator.bind(fakeClient(), target);
    const first = await operator.dispatch({ kind: "prompt", text: "hello", commandId: "c1" });
    expect(first).toEqual({ kind: "accepted", commandId: "c1" });
    expect(await operator.reconcile("c1")).toEqual(first);
    expect(await operator.dispatch({ kind: "prompt", text: "changed", commandId: "c1" })).toEqual(
      first,
    );
  });

  test("rejects always permission without sending it", async () => {
    const client = fakeClient();
    const operator = await OpenCodeOperator.bind(client, target);
    const result = await operator.dispatch({
      kind: "permission",
      requestId: "p1",
      reply: "always",
      commandId: "c2",
    });
    expect(result.kind).toBe("rejected");
  });

  test("replies to structured questions with the pinned SDK shape", async () => {
    const client = fakeClient();
    let request: unknown;
    client.question.reply = async (value: unknown) => {
      request = value;
      return { data: true };
    };
    const operator = await OpenCodeOperator.bind(client, target);
    expect(
      await operator.dispatch({
        kind: "question",
        requestId: "q1",
        answers: [["Alpha", "Beta"], ["A custom answer"]],
        commandId: "c-question",
      }),
    ).toEqual({ kind: "accepted", commandId: "c-question" });
    expect(request).toEqual({
      requestID: "q1",
      directory: "/project",
      answers: [["Alpha", "Beta"], ["A custom answer"]],
    });
  });

  test("normalizes the full multi-question event contract", async () => {
    const operator = await OpenCodeOperator.bind(
      fakeClient([
        {
          payload: {
            type: "question.asked",
            properties: {
              id: "q1",
              sessionID: "s1",
              questions: [
                {
                  header: "Targets",
                  question: "Which targets?",
                  options: [{ label: "Desktop", description: "Electron app" }],
                  multiple: true,
                  custom: true,
                },
              ],
            },
          },
        },
      ]),
      target,
    );
    const seen: OperatorEvent[] = [];
    for await (const event of await operator.events()) seen.push(event);
    expect(seen[0]).toEqual({
      kind: "question",
      eventId: expect.any(String),
      sessionID: "s1",
      requestId: "q1",
      prompt: "Which targets?",
      questions: [
        {
          header: "Targets",
          question: "Which targets?",
          options: [{ label: "Desktop", description: "Electron app" }],
          multiple: true,
          custom: true,
        },
      ],
      verbatim: expect.any(Object),
    });
  });

  test("bounds recent command reconciliation", async () => {
    const operator = await OpenCodeOperator.bind(fakeClient(), target);
    for (let index = 0; index <= 256; index += 1) {
      await operator.dispatch({ kind: "prompt", text: "hello", commandId: `bounded-${index}` });
    }
    expect(await operator.reconcile("bounded-0")).toBeUndefined();
    expect(await operator.reconcile("bounded-256")).toEqual({
      kind: "accepted",
      commandId: "bounded-256",
    });
  });

  test("requires the configured variant when binding from message identity", async () => {
    const client = fakeClient();
    client.session.get = async () => ({ data: { id: "s1", directory: "/project" } });
    client.session.messages = async () => ({
      data: [
        {
          info: {
            role: "user",
            agent: OPERATOR_AGENT,
            model: {
              providerID: OPERATOR_MODEL.providerID,
              modelID: OPERATOR_MODEL.modelID,
              variant: "medium",
            },
          },
          parts: [],
        },
      ],
    });
    expect(OpenCodeOperator.bind(client, target)).rejects.toThrow(
      "agent/model identity does not match target",
    );
  });

  test("normalizes progress, verbatim approval, and finalized assistant text", async () => {
    const events = [
      {
        payload: {
          type: "permission.asked",
          properties: {
            id: "p1",
            sessionID: "s1",
            permission: "bash",
            patterns: ["pwd"],
            metadata: { secret: "must-not-leak" },
          },
        },
      },
      {
        payload: {
          type: "message.part.updated",
          properties: {
            part: {
              sessionID: "s1",
              messageID: "m1",
              type: "text",
              text: "do",
              time: { start: 1 },
            },
          },
        },
      },
      {
        payload: {
          type: "message.part.updated",
          properties: {
            part: { sessionID: "s1", messageID: "m1", type: "tool", state: { status: "running" } },
          },
        },
      },
      {
        payload: {
          type: "message.part.updated",
          properties: {
            part: {
              sessionID: "s1",
              messageID: "m1",
              type: "text",
              text: "done",
              time: { start: 1, end: 2 },
            },
          },
        },
      },
    ];
    const operator = await OpenCodeOperator.bind(fakeClient(events), target);
    const seen: OperatorEvent[] = [];
    for await (const event of await operator.events()) seen.push(event);
    expect(seen[0]).toMatchObject({ kind: "approval", requestId: "p1" });
    expect(seen[0]?.kind === "approval" ? seen[0].prompt : "").toBe("bash: pwd");
    expect(JSON.stringify(seen[0])).not.toContain("must-not-leak");
    expect(seen[1]).toMatchObject({ kind: "progress", text: "running" });
    expect(seen[2]).toMatchObject({ kind: "assistant-text", text: "done", finalized: true });
  });
});
