import { expect } from "bun:test";
import { type LiveGatewayOptions, OpenAiLiveGateway } from "@overseer/provider-openai";
import type { Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { connect, enrollPhone, onCleanup, outcomes } from "./brain-driver-daemon.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { liveContextFixtureSchema } from "./live-context-briefing.ts";
import {
  FakePhoneRealtime,
  openCall,
  choosePersona,
  putPhoneLineSettings,
  settledTurn,
} from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { phoneClient, startTypedWork, type Step } from "./typed-work-fixture.ts";

export const passphrase = "copper maple lantern";
export const lineSession = "phone-line-fixture";
export const line = {
  sessionChannel: "phone_call" as const,
  callerNumber: "+12025550129",
  callDirection: "inbound" as const,
};
/** The owner's day as their calendar has it, and how often it was looked at. */
export function dayWith(title: string) {
  /** While `isAway` the calendar cannot be read. */
  const day = { title, start: "2030-05-14T16:00:00Z", looks: 0, isAway: false };
  const nowIso = "2030-05-14T09:00:00Z";
  const liveContextFixture = {
    ...liveContextFixtureSchema.parse({ nowIso }),
    get calendarEvents() {
      day.looks++;
      if (day.isAway) throw new Error("The calendar does not answer");
      return [{ title: day.title, start: day.start }];
    },
  };
  return { day, extra: { liveContextFixture, phoneTimeZone: "Pacific/Kiritimati" } };
}

/** The owner's call on their phone line, or with `onApp` the same call from their desktop app. */
export async function setup({
  personaId,
  onApp = false,
  asks = true,
  unlock = asks && !onApp,
  hangBeforeWork = false,
  from = line.callerNumber,
  device,
  gateway,
  extra,
  before,
}: {
  personaId?: string;
  onApp?: boolean;
  /** The owner's number is not enough, so that the line waits for the passphrase. */
  asks?: boolean;
  unlock?: boolean;
  hangBeforeWork?: boolean;
  /** The number that calls. The line stays locked for any but the owner's. */
  from?: string;
  /** The phone whose own number it is, in place of the bridge. */
  device?: string;
  gateway?: OpenAiLiveGateway;
  extra?: Parameters<typeof startTypedWork>[0];
  /** What the owner has done in their app before they call. */
  before?: (work: Awaited<ReturnType<typeof startTypedWork>>) => Promise<unknown>;
} = {}) {
  /** What the call was told of approvals. */
  const noted: { key: string; brief: string }[] = [];
  const calls = Object.assign(new FakePhoneRealtime(), {
    noteWatch: (note: (typeof noted)[number]) =>
      note.key !== "send-approval" || noted.push(note) > 0,
  });
  const call = { ...line, callerNumber: from };
  const work = await startTypedWork(
    (ledger) => ({
      openAiRealtime: gateway ?? calls,
      ...(typeof extra === "function" ? extra(ledger) : extra),
    }),
    { isOn: true },
  );
  const { runtime, ledger } = work;
  if (personaId) choosePersona(ledger, personaId);
  enrollPhone(ledger, "pocket");
  const { socket } = await work.owner("chat", "pocket", {
    draftCards: 1,
    actionApprovalCards: 1,
    pluginApprovalCards: 1,
    messageApprovalCards: 1,
    conversationCards: 1,
  });
  const screen = cardScreen(socket, "chat", "android");
  await before?.(work);

  await putPhoneLineSettings(runtime, {
    ownerPhoneNumbers: [line.callerNumber],
    ownerNumberTestBypass: false,
    askOwnerPassphrase: asks,
    ownerPassphrase: asks ? passphrase : null,
  });
  const sessionId = onApp ? "mac" : lineSession;
  const clientId = device && phoneClient(device);
  if (device) enrollPhone(ledger, device, "b".repeat(43));
  const phone = await connect(
    runtime.port!,
    sessionId,
    {
      type: "start",
      owner: device ? "android" : "desktop",
      draftCards: 1,
      actionApprovalCards: 1,
      pluginApprovalCards: 1,
      messageApprovalCards: 1,
      conversationCards: 1,
      ...(!onApp && call),
    },
    clientId,
  );
  onCleanup(() => phone.close());
  await openCall(runtime, sessionId, phone.epoch, onApp ? undefined : call, clientId);
  const providerSessionId = "rtc_" + sessionId;
  let time = 0;
  async function say(text: string, sources: Sources = []) {
    const turn = { providerSessionId, role: "user" as const, startMs: (time += 1000) };
    runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text, sources });
    await settledTurn(ledger, sessionId, turn);
    return turn;
  }
  if (unlock) {
    await say(passphrase);
    expect(runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  }
  const hang = async () =>
    expect(
      (
        await openAiCall(
          runtime,
          "DELETE",
          { sessionId, connectionEpoch: phone.epoch },
          clientId ? { "x-client-id": clientId } : {},
        )
      ).ok,
    ).toBe(true);
  const ask = async (instruction: string, steps: Step[], follow = work.follow) => {
    follow(steps);
    const said = [await say(instruction)];
    if (hangBeforeWork) await hang();
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
      said,
      ...(hangBeforeWork && { afterHangUp: true }),
    });
  };
  const finished = () => outcomes(ledger, sessionId).length;
  return {
    sessionId,
    work,
    ledger,
    say,
    ask,
    hang,
    finished,
    socket,
    screen,
    phone,
    calls,
    noted,
    providerSessionId,
  };
}

export const RULE = "Read out ferry times by the hour of departure.";
/** Changes the owner's standing rules in Settings, as the first of them if there is one. */
export async function saveRule(
  { runtime, ledger }: Awaited<ReturnType<typeof startTypedWork>>,
  text: string,
) {
  const [old] = ledger.standingInstructions.list();
  const change = old
    ? { action: "update", id: old.id, revision: old.revision, text }
    : { action: "add", text };
  const url = `http://127.0.0.1:${runtime.port}/v1/settings/standing-instructions`;
  const saved = await fetch(url, { method: "PUT", body: JSON.stringify(change) });
  expect(saved.ok).toBe(true);
}

export type LiveAppend = { type: string; event_id: string; content: string };

/** The same with the real gateway, which hears what they and she say. */
export async function incoming(
  extra?: Parameters<typeof startTypedWork>[0],
  onApp = false,
  from?: string,
  live: Partial<LiveGatewayOptions> & {
    personaId?: string;
    /** What the service does with an append. */
    onAppend?: (append: LiveAppend, answer: (isTaken: boolean) => void) => void;
    asks?: boolean;
  } = {},
) {
  const { onAppend, personaId, asks, ...options } = live;
  let receive!: (data: string) => void;
  let created = 0;
  let runtime!: Awaited<ReturnType<typeof startTypedWork>>["runtime"];
  const errors: unknown[] = [];
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    timing: { userTurnGapMs: 1, missedDelegationMs: 1 },
    fetch: async () =>
      Response.json({
        session: { id: created++ ? "rtc_studio" : `rtc_${onApp ? "mac" : lineSession}` },
        transport: { sdp: "v=0\r\nanswer" },
      }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message" && created === 1) receive = callback;
      },
      send(data) {
        const append = JSON.parse(String(data)) as LiveAppend;
        const { type, event_id: client_event_id } = append;
        if (!type.endsWith(".append")) return;
        onAppend?.(append, (isTaken) =>
          emit(
            isTaken
              ? { type: `${type}ed`, client_event_id, start_ms: 0 }
              : { type: "error", error: { client_event_id, code: "refused", message: "Too late" } },
          ),
        );
      },
      close() {},
    }),
    activeTask: (id) => runtime.activeTaskInstruction(id),
    classify: async ({ activeTask }) => (activeTask === undefined ? "delegate" : "steer"),
    isPhoneAuthLocked: (id) => runtime?.sessionAuthState(id) === "owner_locked",
    isExternalPhoneSession: (id) => runtime?.sessionTrustTier(id) === "external_phone",
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    onFunctionCall: (call) => runtime.handleOpenAiFunctionCall(call),
    onContextCompacted: (event) => runtime.handleOpenAiContextCompacted(event),
    onError: (error) => errors.push(error),
    ...options,
  });
  const result = await setup({ onApp, asks, unlock: false, from, gateway, extra, personaId });
  runtime = result.work.runtime;
  const emit = (event: object) =>
    receive(JSON.stringify({ event_id: crypto.randomUUID(), ...event }));
  const transcribe = (
    side: "input" | "output",
    delta: string,
    start_ms: number,
    end_ms = start_ms + 500,
  ) => emit({ type: `session.${side}_transcript.delta`, delta, start_ms, end_ms });
  const hear = (delta: string, startMs = 1000, endMs?: number) =>
    transcribe("input", delta, startMs, endMs);
  const says = (delta: string, startMs: number, endMs?: number) =>
    transcribe("output", delta, startMs, endMs);
  /** The line takes the passphrase that the gateway has heard. */
  const unlocks = () =>
    until(() => runtime.sessionAuthState(result.sessionId) === "owner_unlocked");
  return { ...result, emit, hear, says, unlocks, errors };
}
