import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { createOperatorRuntime } from "./runtime.ts";
import {
  FakeOpenAiRealtime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
} from "./runtime-fixture.ts";

const internet = "https://overseer.example.com/";
const tailnet = "https://computer.example.ts.net:8443/";

/** A daemon with the phone of the assistant's line and an ordinary one. */
async function daemon() {
  const ledger = new Ledger(":memory:");
  const pair = (displayName: string) => {
    const { payload } = ledger.createAndroidEnrollmentTicket({ origin: tailnet, displayName });
    const { ticket } = JSON.parse(payload) as { ticket: string };
    const deviceId = crypto.randomUUID();
    const credential = `${displayName}-${crypto.randomUUID()}-${crypto.randomUUID()}`;
    ledger.enrollAndroidDevice({ ticket, deviceId, displayName, credential });
    return { deviceId, headers: { authorization: `Bearer ${credential}` } };
  };
  const line = pair("Line");
  const ordinary = pair("Ordinary");
  const realtime = new FakeOpenAiRealtime();
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(new FakeOperator()),
    openAiRealtime: realtime,
    addresses: { internet, tailnet },
    phoneLineControl: new PhoneLineControlBridge({ authorizedDeviceId: line.deviceId }),
    authenticate(request) {
      const credential = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const device = ledger.authenticateAndroidDevice(credential);
      return device ? { kind: "device", deviceId: device.deviceId } : false;
    },
  });
  const port = runtime.port!;
  return { runtime, port, realtime, line, ordinary };
}

test("each answer says that it is the daemon's, and tells a phone where to find it", async () => {
  const { runtime, port, line, ordinary } = await daemon();
  try {
    const answer = async (path: string, headers?: Record<string, string>) => {
      const { status, headers: got } = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
      return [status, got.get("x-overseer"), got.get("x-overseer-addresses")];
    };
    const self = "/v1/android/devices/self";
    expect(await answer(self, ordinary.headers)).toEqual([200, "1", `${internet} ${tailnet}`]);
    expect(await answer(self, line.headers)).toEqual([200, "1", `${tailnet} ${internet}`]);
    expect(await answer("/v1/nothing", ordinary.headers)).toEqual([
      404,
      "1",
      `${internet} ${tailnet}`,
    ]);
    // Whoever is not paired learns no address.
    expect(await answer(self)).toEqual([401, "1", null]);
    expect(await answer("/health")).toEqual([200, "1", null]);
  } finally {
    await runtime.close();
  }
});

test("a phone call goes on after the phone's connection was cut, and not once it is over", async () => {
  const { runtime, port, realtime, line } = await daemon();
  const connect = () => Inbox.open(`ws://127.0.0.1:${port}/v1/control`, line.headers);
  const onPhone = { sessionChannel: "phone_call", callDirection: "outbound" };
  const session = { sessionId: "voice-1", provider: "openai", owner: "android", ...onPhone };
  const first = await connect();
  const sockets = [first];
  try {
    first.socket.send(
      JSON.stringify({ type: "start", nativePhoneCallId: "call-1", phoneHold: 1, ...session }),
    );
    const { connectionEpoch } = await first.type("session");
    const body = { connectionEpoch, ...onPhone };
    expect((await openAiCall(runtime, "POST", body, line.headers)).ok).toBeTrue();
    first.socket.close();

    const again = async () => {
      const inbox = await connect();
      sockets.push(inbox);
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          afterSequence: 1,
          callUnderway: 1,
          phoneHold: 1,
          ...session,
        }),
      );
      return inbox;
    };
    const second = await again();
    const resumed = await second.type("session");
    expect(resumed.connectionEpoch).toBeGreaterThan(connectionEpoch as number);
    // She still hears of the line, and the phone can still hang up.
    second.socket.send(
      JSON.stringify({
        type: "client.phone-hold",
        sessionId: "voice-1",
        connectionEpoch: resumed.connectionEpoch,
        onHold: true,
      }),
    );
    await until(() => realtime.watched.some(({ key }) => key === "phone-hold"));
    const end = { connectionEpoch: resumed.connectionEpoch };
    expect((await openAiCall(runtime, "DELETE", end, line.headers)).ok).toBeTrue();

    const { error } = await (await again()).type("error");
    expect(error).toMatchObject({ message: "This phone call is over" });
  } finally {
    for (const { socket } of sockets) socket.close();
    await runtime.close();
  }
});
