/** A session on the real daemon runtime that has one thread for the chat and one for calls. */
import type { OperatorLane } from "@overseer/operator-contract";
import { until } from "@overseer/test-support";
import { outcomes } from "./brain-driver-daemon.ts";
import type { Ledger } from "./ledger.ts";
import { currentThread } from "./operator-lanes.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { CARDS, type Step, startTypedWork } from "./typed-work-fixture.ts";

export const MAC = "mac";
export const count = (text: string, words: string) => text.split(words).length - 1;
export const laneOf = (ledger: Ledger, commandId: string) =>
  ledger.taskDispatchForCommand(commandId)!.lane;

/** A helper that notes something. The request goes on without it after a second. */
export const note = (text: string): Step => [
  "spawn_agent",
  { task_name: text, message: `Note ${text}`, plugins: ["messenger"], timeout_ms: 1_000 },
];

/** The same, and the request waits for it. */
export const working = (text: string): Step => [
  "spawn_agent",
  { task_name: text, message: `Note ${text}`, plugins: ["messenger"] },
];

export async function session({
  isOn = true,
  isWithheld = false,
  ownsMac = false,
  realtime = new FakePhoneRealtime(),
  withLedger,
  ...options
}: {
  isOn?: boolean;
  isWithheld?: boolean;
  ownsMac?: boolean;
  realtime?: FakePhoneRealtime;
  /** Options that need the ledger. */
  withLedger?: (ledger: Ledger) => Partial<OperatorRuntimeOptions>;
} & Partial<OperatorRuntimeOptions> = {}) {
  const chatLane = { isOn };
  const work = await startTypedWork(
    (ledger) => ({
      openAiRealtime: realtime,
      isSessionExcludedFromHindsight: () => isWithheld,
      ...options,
      ...withLedger?.(ledger),
    }),
    chatLane,
    ownsMac,
  );
  /** On an app that can show every card. */
  const owner = () => work.owner(MAC, undefined, { ...CARDS, chatApprovalCards: 1 });
  const endings = () => outcomes(work.ledger, MAC).length;
  const helpers = () =>
    work.ledger.database
      .query<{ id: string; name: string; status: string }, []>(
        "SELECT agent_id AS id, task_name AS name, status FROM brain_subagents ORDER BY created_at",
      )
      .all();
  const typed = async (words: string, says: string, steps: Step[] = []) => {
    const { say } = await owner();
    return say(crypto.randomUUID(), words, [], [...steps, { says }]);
  };
  const begin = async () => {
    const { socket } = await owner();
    await openCall(work.runtime, MAC, socket.epoch);
    return {
      socket,
      hangUp: () =>
        openAiCall(work.runtime, "DELETE", { sessionId: MAC, connectionEpoch: socket.epoch }),
    };
  };
  return {
    ...work,
    work,
    /** Whether the thread that this lane has now is at rest. */
    isAtRest(lane: OperatorLane = "chat") {
      const thread = currentThread(work.ledger.database, { sessionId: MAC, lane });
      return thread !== undefined && work.runtime.isThreadAtRest(thread);
    },
    realtime,
    chatLane,
    helpers,
    begin,
    owner,
    /** Sends the owner's words, and returns the last request with all that their thread then holds. */
    async typed(...words: Parameters<typeof typed>) {
      const sent = await typed(...words);
      // Work that the words were passed on to can ask the model last.
      return (sent.findLast(({ isChat }) => isChat) ?? sent.at(-1)!).text;
    },
    /**
     * Has a call ask for work, and hangs up while a helper is at it. The work and the helper go on
     * until the function that this returns runs.
     */
    async leaveWorking(what: string) {
      const release = work.holdWorkers();
      const { hangUp } = await begin();
      const before = helpers().length;
      work.follow([working(what)]);
      await work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction: `Note ${what}`,
      });
      await until(() => helpers().length > before);
      await hangUp();
      return release;
    },
    /** The same for work that a call asks for. */
    async onCall(instruction: string, says: string, steps: Step[] = []) {
      const { hangUp } = await begin();
      const ended = endings();
      work.follow([...steps, { says }]);
      await work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction,
      });
      await until(() => endings() > ended);
      await hangUp();
      return work.requests.at(-1)!.text;
    },
  };
}
