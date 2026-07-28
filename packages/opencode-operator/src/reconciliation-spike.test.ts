import { describe, expect, test } from "bun:test";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";

type PromptLookupObservation =
  | {
      kind: "found";
      message: {
        info: {
          id: string;
          sessionID: string;
          role: string;
          agent?: string;
          model?: { providerID?: string; modelID?: string; variant?: string };
        };
        parts: { type?: string; text?: string }[];
      };
    }
  | { kind: "not-found" }
  | { kind: "lookup-failed" };

type ExpectedPrompt = {
  messageID: string;
  sessionID: string;
  agent: string;
  providerID: string;
  modelID: string;
  variant: string;
  text: string;
};

function modelPromptLookupOutcome(observation: PromptLookupObservation, expected: ExpectedPrompt) {
  if (observation.kind !== "found") {
    return {
      kind: "indeterminate",
      reason:
        observation.kind === "not-found"
          ? "an asynchronous prompt may not have persisted yet"
          : "the authoritative lookup did not complete",
    } as const;
  }

  const { info, parts } = observation.message;
  const matches =
    info.id === expected.messageID &&
    info.sessionID === expected.sessionID &&
    info.role === "user" &&
    info.agent === expected.agent &&
    info.model?.providerID === expected.providerID &&
    info.model.modelID === expected.modelID &&
    info.model.variant === expected.variant &&
    parts.some((part) => part.type === "text" && part.text === expected.text);

  return matches
    ? ({ kind: "accepted", providerMessageId: expected.messageID } as const)
    : ({
        kind: "indeterminate",
        reason: "the correlated OpenCode message conflicts with the dispatched prompt",
      } as const);
}

const expectedPrompt: ExpectedPrompt = {
  messageID: "msg_overseer_command_01",
  sessionID: "ses_operator_01",
  agent: "overseer",
  providerID: "openai",
  modelID: "gpt-5.6-terra",
  variant: "low",
  text: "Inspect the adapter",
};

function matchingMessage() {
  return {
    info: {
      id: expectedPrompt.messageID,
      sessionID: expectedPrompt.sessionID,
      role: "user" as const,
      agent: expectedPrompt.agent,
      model: {
        providerID: expectedPrompt.providerID,
        modelID: expectedPrompt.modelID,
        variant: expectedPrompt.variant,
      },
      time: { created: 1 },
    },
    parts: [
      {
        id: "prt_overseer_command_01",
        sessionID: expectedPrompt.sessionID,
        messageID: expectedPrompt.messageID,
        type: "text" as const,
        text: expectedPrompt.text,
      },
    ],
  };
}

describe("OpenCode ambiguous-dispatch reconciliation spike", () => {
  test("the pinned SDK sends a caller-owned message ID and retrieves that exact message", async () => {
    const requests: Request[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request.clone());
      if (request.method === "POST") return new Response(null, { status: 204 });
      return Response.json(matchingMessage());
    }) as typeof fetch;
    const client = createOpencodeClient({
      baseUrl: "http://opencode.test",
      directory: "/project",
      fetch: fakeFetch,
    });

    const submitted = await client.session.promptAsync({
      sessionID: expectedPrompt.sessionID,
      directory: "/project",
      messageID: expectedPrompt.messageID,
      agent: expectedPrompt.agent,
      model: { providerID: expectedPrompt.providerID, modelID: expectedPrompt.modelID },
      variant: expectedPrompt.variant,
      parts: [{ type: "text", text: expectedPrompt.text }],
    });
    const lookedUp = await client.session.message({
      sessionID: expectedPrompt.sessionID,
      messageID: expectedPrompt.messageID,
      directory: "/project",
    });

    expect(submitted.error).toBeUndefined();
    expect(lookedUp.data).toEqual(matchingMessage());
    expect(new URL(requests[0]!.url).pathname).toBe(
      `/session/${expectedPrompt.sessionID}/prompt_async`,
    );
    expect(await requests[0]!.json()).toMatchObject({ messageID: expectedPrompt.messageID });
    expect(new URL(requests[1]!.url).pathname).toBe(
      `/session/${expectedPrompt.sessionID}/message/${expectedPrompt.messageID}`,
    );
  });

  test("only an exact correlated user message confirms acceptance", () => {
    expect(
      modelPromptLookupOutcome({ kind: "found", message: matchingMessage() }, expectedPrompt),
    ).toEqual({ kind: "accepted", providerMessageId: expectedPrompt.messageID });

    const conflicting = matchingMessage();
    conflicting.parts[0]!.text = "different command";
    expect(
      modelPromptLookupOutcome({ kind: "found", message: conflicting }, expectedPrompt),
    ).toEqual({
      kind: "indeterminate",
      reason: "the correlated OpenCode message conflicts with the dispatched prompt",
    });
  });

  test("not-found and failed lookups remain indeterminate", () => {
    expect(modelPromptLookupOutcome({ kind: "not-found" }, expectedPrompt)).toEqual({
      kind: "indeterminate",
      reason: "an asynchronous prompt may not have persisted yet",
    });
    expect(modelPromptLookupOutcome({ kind: "lookup-failed" }, expectedPrompt)).toEqual({
      kind: "indeterminate",
      reason: "the authoritative lookup did not complete",
    });
  });

  test("the pinned SDK preserves a message lookup 404 as an error", async () => {
    const fakeFetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json(
        { name: "NotFoundError", data: { message: "message not found" } },
        { status: 404 },
      )) as typeof fetch;
    const client = createOpencodeClient({
      baseUrl: "http://opencode.test",
      fetch: fakeFetch,
    });

    const result = await client.session.message({
      sessionID: expectedPrompt.sessionID,
      messageID: expectedPrompt.messageID,
      directory: "/project",
    });

    expect(result.data).toBeUndefined();
    expect(result.error).toBeDefined();
  });
});
