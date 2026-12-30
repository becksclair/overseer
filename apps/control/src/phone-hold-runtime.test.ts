import { afterEach, expect, setSystemTime, test } from "bun:test";
import { until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { endPhoneCallToolName } from "./phone-call-tools.ts";
import { controlPrompts } from "./prompts/index.ts";
import { createOperatorRuntime } from "./runtime.ts";
import {
  FakeOpenAiRealtime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
} from "./runtime-fixture.ts";

afterEach(() => setSystemTime());

test("she is told that her phone call is on hold, and for how long once it is back", async () => {
  let theirs = "Abrimos de";
  const realtime = Object.assign(new FakeOpenAiRealtime(), {
    phoneCutOff: () => () => ({ theirs }),
  });
  const runtime = await createOperatorRuntime({
    ledger: new Ledger(":memory:"),
    operators: managerFor(new FakeOperator()),
    openAiRealtime: realtime,
    authenticate: () => ({ kind: "admin" }),
    phoneCallControl: { endCall: () => expect.unreachable(), sendDtmf() {} },
  });
  const line = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
  try {
    const onPhone = { sessionChannel: "phone_call", callDirection: "outbound" };
    const start = { type: "start", sessionId: "voice-1", provider: "openai", owner: "desktop" };
    line.socket.send(JSON.stringify({ ...start, ...onPhone, phoneHold: 1 }));
    const { connectionEpoch } = await line.type("session");
    expect((await openAiCall(runtime, "POST", { connectionEpoch, ...onPhone })).ok).toBeTrue();

    const told = () => realtime.watched.filter(({ key }) => key === "phone-hold");
    const hold = (onHold: boolean) =>
      line.socket.send(
        JSON.stringify({
          type: "client.phone-hold",
          sessionId: "voice-1",
          connectionEpoch,
          onHold,
        }),
      );
    // Calls to somebody else are in Spanish unless they are set otherwise.
    const { phoneOnHold, phoneOffHold } = controlPrompts("es-ES");
    setSystemTime(new Date("2026-12-30T10:00:00.000Z"));
    // Back from a hold that nobody told of is no news, and neither is the same hold again.
    hold(false);
    hold(true);
    hold(true);
    await until(() => told().length === 1);
    // The last words before the cut were still being transcribed.
    theirs = "Abrimos de nueve";
    setSystemTime(new Date("2026-12-30T10:02:10.000Z"));
    hold(false);
    await until(() => told().length === 2);
    expect(told().map(({ brief }) => brief)).toEqual([phoneOnHold, phoneOffHold(130, { theirs })]);
    expect(told()[1]!.brief).toContain("«Abrimos de nueve»");
    // Nobody was speaking, so nothing broke off.
    expect(phoneOffHold(130, {})).toBe(phoneOffHold(130));
    expect(phoneOffHold(130)).not.toContain("se cortó");
    expect(phoneOffHold(130)).toContain("130 segundos");
    expect(controlPrompts("en").phoneOffHold(130)).toContain("130 seconds");
    // If nobody speaks then, she is given a reason to, as whoever is there may wait for nothing.
    const { phoneLineSilent } = controlPrompts("es-ES");
    expect(realtime.nudges).toEqual([phoneLineSilent]);

    hold(true);
    await until(() => told().length === 3);
    const end = runtime.invokePhoneCallTool({
      sessionId: "voice-1",
      name: endPhoneCallToolName,
      arguments: { reason: "done" },
    });
    expect(await end).toMatchObject({ ended: false, onHold: true });
    // Until it is back, nobody would hear her.
    expect(realtime.nudges).toHaveLength(1);
    hold(false);
    await until(() => realtime.nudges.length === 2);
  } finally {
    line.socket.close();
    await runtime.close();
  }
});
