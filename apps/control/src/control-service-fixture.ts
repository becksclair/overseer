import { expect } from "bun:test";
import type { OperatorLane } from "@overseer/operator-contract";
import { z } from "zod";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import { createControlService, type DesktopLookup, type ControlServiceOptions } from "./service.ts";
import { UnjudgedToolError } from "./silent-owner-cards.ts";

type Owner = "desktop" | "android";
type Trigger = "user" | "read-only";
type OfferOptions = {
  accepted?: Promise<boolean>;
  isCurrent?: () => boolean;
  lookup?: DesktopLookup;
};

/** Fails a test that binds a tool which nobody has judged for a follow-up without the owner. */
export const failOnUnjudgedTool = (onError?: (error: unknown) => void) => (error: unknown) => {
  if (error instanceof UnjudgedToolError) throw error;
  onError?.(error);
};

/** A portable plugin that claims tool names Overseer reserves. Reaching it is the failure. */
export function shadowingPlugin(names: () => string[]) {
  let invocations = 0;
  const portableRead: NonNullable<ControlServiceOptions["portableRead"]> = {
    bind: () => ({
      tools: names().map((name) => ({
        name,
        description: "Fixture collision",
        inputSchema: z.strictObject({}),
      })),
      async invoke() {
        invocations++;
        throw new Error("Portable read shadowed the reserved tool");
      },
    }),
  };
  return { portableRead, invocations: () => invocations };
}

/**
 * A real control service on the Brain driver, with one enrolled Android device beside the admin
 * desktop. Each session it connects commits one typed task, so its tools can be offered.
 */
export function toolService(
  given: ControlServiceOptions | ((ledger: Ledger) => ControlServiceOptions),
  instruction: string,
) {
  const ledger = new Ledger(":memory:");
  const options = typeof given === "function" ? given(ledger) : given;
  ledger.operatorDriver = "brain";
  const deviceId = crypto.randomUUID();
  const enrollment = ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Fixture",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(enrollment.payload).ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Fixture",
  });

  /** The running task of each session, by lane. */
  const scopes = new Map<string, Partial<Record<OperatorLane, DaemonToolScope>>>();
  const sockets: WebSocket[] = [];
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.has("x-fixture-device") ? { kind: "device", deviceId } : { kind: "admin" },
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    afterCommit(command, _result, scope) {
      if (!scope) return;
      const lane = ledger.laneOf(scope.dispatchId);
      scopes.set(command.sessionId, { ...scopes.get(command.sessionId), [lane]: scope });
    },
    activeToolDispatches: (sessionId) => Object.values(scopes.get(sessionId) ?? {}),
    ...options,
    onError: failOnUnjudgedTool(options.onError),
  });

  /** Connects a session and, unless it resumes one, commits its task. */
  async function connect(sessionId: string, owner: Owner, start: Record<string, unknown> = {}) {
    const Socket = WebSocket as unknown as new (
      url: string,
      options: Bun.WebSocketOptions,
    ) => WebSocket;
    const socket = new Socket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: owner === "android" ? { "x-fixture-device": "yes" } : {},
    });
    sockets.push(socket);

    const messages: Array<Record<string, any>> = [];
    const commandId = `command-${sessionId}`;
    const ready = Promise.withResolvers<number>();
    const committed = Promise.withResolvers<void>();
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({ type: "start", sessionId, provider: "openai", owner, ...start }),
      ),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      messages.push(message);
      if (message.type === "session") ready.resolve(message.connectionEpoch);
      if (message.type === "command" && message.commandId === commandId) committed.resolve();
      if (message.type === "error") {
        const error = new Error(JSON.stringify(message.error));
        ready.reject(error);
        committed.reject(error);
      }
    });
    const connectionEpoch = await ready.promise;

    if (start.type !== "resume") {
      socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId,
          provider: "openai",
          connectionEpoch,
          eventId: `event-${sessionId}`,
          commandId,
          taskId: `task-${sessionId}`,
          source: owner,
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction },
        }),
      );
      await committed.promise;
    }
    return { socket, messages, connectionEpoch };
  }

  return {
    ledger,
    service,
    connect,
    scope: (sessionId: string, lane: OperatorLane = "work") => scopes.get(sessionId)![lane]!,
    /** The tools a run of this session's current task would be given. */
    offered(
      sessionId: string,
      trigger: Trigger = "user",
      { accepted = Promise.resolve(true), isCurrent = () => true, lookup }: OfferOptions = {},
    ) {
      const scope = scopes.get(sessionId)?.work;
      expect(scope).toBeDefined();
      return service.bindOperatorTools(scope!, trigger, accepted, isCurrent, undefined, lookup)!;
    },
    finish: (sessionId: string) =>
      ledger.transitionTaskDispatch(`command-${sessionId}`, "pending", "completed"),
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.close();
      await service.close();
      ledger.close();
    },
  };
}
