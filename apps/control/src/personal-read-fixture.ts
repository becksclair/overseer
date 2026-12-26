import { expect } from "bun:test";

export const scopeOf = (taskId: string) => ({
  sessionId: "voice",
  taskId,
  dispatchId: `dispatch-${taskId}`,
  threadGeneration: 1,
  contextEpoch: 1,
  connectionEpoch: 1,
  ownerId: "desktop",
});

/** A refused setting must name its variable and never repeat a value from its config. */
export const rejectionOf =
  (variable: string, config: Record<string, string>) => (configure: () => unknown) => {
    let error: unknown;
    try {
      configure();
    } catch (reason) {
      error = reason;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(variable);
    for (const secret of Object.values(config)) expect(message).not.toContain(secret);
    return message;
  };

export const tokenReply =
  (accessToken: string, scope: string) =>
  (body: Record<string, unknown> = {}) =>
    Response.json({
      access_token: accessToken,
      expires_in: 3599,
      token_type: "Bearer",
      scope,
      ...body,
    });

/** What a Calendar read says of itself, for a fake whose events are all that matters. */
export const calendarCoverage = {
  calendar: null,
  listed: { from: "2030-01-01T00:00:00Z", untilExclusive: "2030-01-08T00:00:00Z" },
  notCovered: [],
};

type OfferedTool = { name: string };

/** Every tool a model request offers, whether listed up front or added by its input. */
export const toolNames = ({
  tools,
  input,
}: {
  tools?: OfferedTool[];
  input: readonly { tools?: OfferedTool[] }[];
}) => [...(tools ?? []), ...input.flatMap((item) => item.tools ?? [])].map(({ name }) => name);
