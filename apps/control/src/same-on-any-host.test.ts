/**
 * What she can do for her owner does not depend on the host, on the device they use or on whether a
 * desktop app is connected. The daemon runtime and the definitions of the tools are the real ones,
 * and each surface is asked something, so these are the tools that the model really got.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { everyTool } from "./every-tool-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { ONLY_THERE } from "./only-there.ts";
import { setup } from "./owner-line-fixture.ts";
import { openCall, settledTurn } from "./phone-runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  draftCards: 1,
  conversationCards: 1,
};
const PHONE = { ...CARDS, phoneActions: 1, intentActions: 1 };
const COMPUTER = { ...CARDS, desktopMapActions: 1 };

type Work = Awaited<ReturnType<typeof startTypedWork>>;

/** A daemon with everything set up. */
async function everything() {
  const all = await everyTool(onCleanup);
  return (ledger: Ledger): Partial<OperatorRuntimeOptions> => {
    // The runtime has its own calls, and the fixture its own plugins and workers.
    const {
      phoneCallBinding: _,
      voiceScenes: _scenes,
      brainSubagents: _workers,
      connectorEvents: _events,
      ...options
    } = all.options(ledger);
    return options as Partial<OperatorRuntimeOptions>;
  };
}

/** The tools that the model gets for what the owner says on the call in this app. */
async function saidOnCall(
  { runtime, ledger, requests }: Work,
  sessionId: string,
  epoch: number,
  clientId?: string,
) {
  await openCall(runtime, sessionId, epoch, { sessionChannel: "standard" }, clientId);
  const providerSessionId = `rtc_${sessionId}`;
  const turn = { providerSessionId, role: "user" as const, startMs: 1000 };
  const text = "Look into it.";
  runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text, sources: [] });
  await settledTurn(ledger, sessionId, turn);
  const [asked, ended] = [requests.length, outcomes(ledger, sessionId).length];
  await runtime.handleOpenAiFunctionCall({
    voiceSessionId: sessionId,
    providerSessionId,
    providerCallId: crypto.randomUUID(),
    name: "delegate_to_operator",
    instruction: text,
    said: [turn],
  });
  await until(() => outcomes(ledger, sessionId).length > ended);
  return requests[asked]!.tools;
}

type Surface = "typed" | "call" | "line" | "job after the line";
async function toolsOn(surface: Surface, app: "phone" | "computer", isHost = false) {
  const extra = await everything();
  if (surface === "line" || surface === "job after the line") {
    const { ask, finished, work } = await setup({
      hangBeforeWork: surface !== "line",
      extra: extra as never,
    });
    const asked = work.requests.length;
    await ask("Look into it.", []);
    await until(() => finished() === 1);
    return new Set(work.requests[asked]!.tools);
  }
  const work = await startTypedWork(extra as never, { isOn: true }, isHost);
  enrollPhone(work.ledger, "pocket");
  const owner = await (app === "phone"
    ? work.owner("owner", "pocket", PHONE)
    : work.owner("owner", undefined, COMPUTER));
  if (surface === "call") {
    const clientId = app === "phone" ? "android:pocket" : undefined;
    return new Set(await saidOnCall(work, "owner", owner.socket.epoch, clientId));
  }
  const [request] = await owner.say("ask", "Look into it.", [], []);
  return new Set(request!.tools);
}

test("every tool is on every surface of the owner, or says why where it is bound", async () => {
  const surfaces = {
    "typed on the phone": await toolsOn("typed", "phone"),
    "typed on another computer": await toolsOn("typed", "computer"),
    "typed on the daemon's computer": await toolsOn("typed", "computer", true),
    "call on the phone": await toolsOn("call", "phone"),
    "call on another computer": await toolsOn("call", "computer"),
    "call on the daemon's computer": await toolsOn("call", "computer", true),
    "unlocked line": await toolsOn("line", "phone"),
    "job after the line": await toolsOn("job after the line", "phone"),
  };
  const all = new Set<string>();
  for (const tools of Object.values(surfaces)) for (const tool of tools) all.add(tool);
  const missing: string[] = [];
  for (const [surface, tools] of Object.entries(surfaces))
    for (const tool of all)
      if (!tools.has(tool) && !ONLY_THERE.has(tool)) missing.push(`${tool}: ${surface}`);
  expect(missing).toEqual([]);
  // The computer that the daemon runs on makes no difference to a request in the app.
  const { "typed on another computer": elsewhere, "typed on the daemon's computer": here } =
    surfaces;
  expect([...here].toSorted()).toEqual([...elsewhere].toSorted());
  // Without this the test would also pass if nothing were bound.
  for (const tool of ["js", "delegate_coding", "op_list_items", "find_procedures", "list_routines"])
    expect(all).toContain(tool);
});
