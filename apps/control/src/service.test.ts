import { conversationReader } from "./conversation-fixture.ts";
import { append, enrollPhone, revokePhone, startSession } from "./main-conversation-fixture.ts";
import { VoiceScenes } from "./voice-scenes.ts";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { loadBundledPersonas } from "@overseer/personas";
import { arrival, until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { createControlService, type ControlServiceOptions } from "./service.ts";
import { Ledger } from "./ledger.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { resetBoundSession, startBoundSession, t3Ledger } from "./test-support.ts";
import {
  DEFAULT_VOICE_SETTINGS,
  personaSummaryLanguage,
  settingsCapabilitiesSchema,
  withBrainChoice,
} from "@overseer/protocol";
import { brainChoice } from "./operator-drivers.ts";
import { unavailable } from "./test-support.ts";

type Message = Record<string, any>;

class SocketInbox {
  readonly socket: WebSocket;
  readonly #messages: Message[] = [];
  readonly #waiters: Array<(message: Message) => void> = [];

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Message;
      const waiter = this.#waiters.shift();
      if (waiter) waiter(message);
      else this.#messages.push(message);
    });
  }

  static async open(url: string, headers?: Record<string, string>): Promise<SocketInbox> {
    const socket = headers
      ? new (WebSocket as unknown as {
          new (url: string, options: { headers: Record<string, string> }): WebSocket;
        })(url, { headers })
      : new WebSocket(url);
    const inbox = new SocketInbox(socket);
    await new Promise<void>((resolve, reject) => {
      inbox.socket.addEventListener("open", () => resolve(), { once: true });
      inbox.socket.addEventListener("error", () => reject(new Error("websocket open failed")), {
        once: true,
      });
    });
    return inbox;
  }

  async next(type?: string): Promise<Message> {
    for (;;) {
      const message =
        this.#messages.shift() ??
        (await arrival(
          new Promise<Message>((resolve) => this.#waiters.push(resolve)),
          type ?? "the next message",
        ));
      if (!type || message.type === type) return message;
    }
  }

  async hasQueued(type: string, waitMs = 40): Promise<boolean> {
    await Bun.sleep(waitMs);
    return this.#messages.some((message) => message.type === type);
  }
}

const command = (epoch: number, id = "cmd-1") => ({
  protocolVersion: 1,
  sessionId: "session-1",
  provider: "openai",
  connectionEpoch: epoch,
  eventId: `event-${id}`,
  commandId: id,
  source: "desktop",
  ingestionPolicy: "eligible",
  createdAt: new Date().toISOString(),
  type: "TaskSteer",
  taskId: "task-1",
  payload: { instruction: "go" },
});

const resetCommand = (epoch: number) => ({
  protocolVersion: 1,
  sessionId: "session-1",
  provider: "openai",
  connectionEpoch: epoch,
  eventId: "event-reset-1",
  commandId: "reset-1",
  source: "desktop",
  ingestionPolicy: "eligible",
  createdAt: new Date().toISOString(),
  type: "SessionReset",
  payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
});

const sessionBinding = (sessionId: string) => ({
  voiceSessionId: sessionId,
  threadGeneration: 1,
  contextEpoch: 1,
  opencodeSessionId: `opencode-${sessionId}`,
  directory: "/project",
  agent: "overseer",
  providerId: "openai",
  modelId: "gpt-5.6-terra",
  variant: "low",
});

const activeDeviceTask = () => ({ taskId: "device-task", dispatchId: "device-dispatch" });
function deviceBinding(
  service: ReturnType<typeof createControlService>,
  sessionId: string,
  trigger: "user" | "read-only" = "user",
  voice = false,
  replay = false,
) {
  const context = service.currentDaemonToolContext(sessionId);
  return (
    context &&
    service.bindOperatorTools(
      { ...context, ...activeDeviceTask() },
      trigger,
      Promise.resolve(true),
      () => true,
      undefined,
      undefined,
      replay,
      voice,
    )
  );
}
async function invokeDevice(
  binding: ReturnType<typeof deviceBinding>,
  name: string,
  args: unknown,
) {
  if (!binding?.tools.some((tool) => tool.name === name)) return undefined;
  const result = await binding.invoke(name, args, { toolCallId: crypto.randomUUID() });
  return result &&
    typeof result === "object" &&
    "kind" in result &&
    result.kind === "untrusted" &&
    "data" in result
    ? result.data
    : undefined;
}

function enrollTestDevice(
  ledger: Ledger,
  deviceId: string,
  credential: string,
  displayName: string,
) {
  const issued = ledger.createAndroidEnrollmentTicket({
    origin: "https://overseer.example.test/",
    displayName,
  });
  const payload = JSON.parse(issued.payload) as { ticket: string };
  ledger.enrollAndroidDevice({ ticket: payload.ticket, deviceId, credential, displayName });
}

describe("control service", () => {
  test("installed apps can open Renata sessions and read their history", async () => {
    const ledger = t3Ledger();
    startBoundSession(ledger, "in-italiano", "openai", "desktop", sessionBinding("in-italiano"), {
      ...DEFAULT_VOICE_SETTINGS,
      persona_id: "renata",
    });
    const service = createControlService({ ledger, authenticate: () => ({ kind: "admin" }) });
    const client = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
    try {
      client.socket.send(
        JSON.stringify({
          type: "resume",
          afterSequence: 0,
          sessionId: "in-italiano",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await client.next("session");
      const history = ledger.sessionCatalogPage(undefined, {}).sessions;
      expect(history).toHaveLength(1);
      expect(session.persona).toEqual(history[0]!.persona);
      expect(session.persona.id).toBe("renata");
      expect(session.persona).not.toHaveProperty("language");
      expect(personaSummaryLanguage(session.persona)).toBe("it-IT");
      expect(session.livePersona.voice).toBe("voice_6b3305bc96b48191b9e3161f76fea45b");
    } finally {
      client.socket.close();
      await service.close();
      ledger.close();
    }
  });

  test("refuses a voice provider it does not know", async () => {
    const service = createControlService({ authenticate: () => ({ kind: "admin" }) });
    const client = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
    try {
      client.socket.send(
        JSON.stringify({ type: "start", sessionId: "s", provider: "other", owner: "desktop" }),
      );
      expect(await client.next()).toMatchObject({
        type: "error",
        error: { message: "Unknown voice provider" },
      });
    } finally {
      client.socket.close();
      await service.close();
    }
  });

  test("keeps T3 out of ordinary settings and lists favorites for the report picker", async () => {
    const service = createControlService({
      authenticate: () => true,
      operatorCatalog: async () => [
        {
          instance_id: "codex",
          display_name: "Codex",
          driver_kind: "codex",
          omitted_models: 4,
          models: [
            { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", favorite: true, options: [] },
            { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: [] },
          ],
        },
      ],
    });
    try {
      const defaultRes = await fetch(`http://127.0.0.1:${service.port}/v1/settings/capabilities`);
      const defaultBody = settingsCapabilitiesSchema.parse(await defaultRes.json());
      expect(defaultBody.operator.available).toBe(false);
      expect(defaultBody.operator.providers).toEqual([]);

      const withFavoritesRes = await fetch(
        `http://127.0.0.1:${service.port}/v1/settings/capabilities?includeFavorites=1`,
      );
      const withFavoritesBody = settingsCapabilitiesSchema.parse(await withFavoritesRes.json());
      expect(withFavoritesBody.operator.available).toBe(true);
      expect(withFavoritesBody.operator.providers[0]!.models).toEqual([
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", favorite: true, options: [] },
        { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: [] },
      ]);
    } finally {
      await service.close();
    }
  });

  test("keeps composer model changes on the device's own session", async () => {
    const ledger = t3Ledger();
    const owner = crypto.randomUUID();
    enrollTestDevice(ledger, owner, "a".repeat(43), "Phone");
    startBoundSession(
      ledger,
      "mobile",
      "openai",
      "android",
      sessionBinding("mobile"),
      undefined,
      owner,
    );
    const choice = { instanceId: "codex", model: "model", effort: "high" };
    let writes = 0;
    const service = createControlService({
      ledger,
      authenticate: (req) => ({
        kind: "device",
        deviceId: req.headers.get("authorization") === "owner" ? owner : "other-device",
      }),
      threadModel: async (id, selection) => {
        expect(id).toBe("mobile");
        if (selection) {
          expect(selection).toEqual(choice);
          writes++;
        }
        return choice;
      },
    });
    try {
      const url = `http://127.0.0.1:${service.port}/v1/sessions/mobile/operator-model`;
      const patch = (authorization: string, body: unknown) =>
        fetch(url, { method: "PATCH", headers: { authorization }, body: JSON.stringify(body) });
      expect((await patch("other", choice)).status).toBe(403);
      expect((await patch("owner", { ...choice, options: [] })).status).toBe(400);
      expect(await (await patch("owner", choice)).json()).toEqual(choice);
      expect(writes).toBe(1);
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("serves one validated settings contract with revision and session fencing", async () => {
    const ledger = t3Ledger();
    startBoundSession(ledger, "settings-session", "openai", "desktop", {
      voiceSessionId: "settings-session",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "opencode-settings",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    });
    const service = createControlService({
      ledger,
      authenticate: (request) => request.headers.get("authorization") === "Bearer test",
    });
    const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
    try {
      const base = `http://127.0.0.1:${service.port}/v1`;
      const capabilities = await fetch(`${base}/settings/capabilities`, { headers });
      expect(capabilities.status).toBe(200);
      const capabilitiesBody = await capabilities.json();
      expect(capabilitiesBody.realtime.models.map((model: any) => model.id)).toEqual([
        "gpt-live-1.2",
      ]);
      expect(capabilitiesBody.realtime.speech_eagerness).toMatchObject({
        default: "medium",
        options: [
          { id: "low", label: "Patient" },
          { id: "medium", label: "Balanced" },
          { id: "high", label: "Snappy" },
        ],
      });
      expect(capabilitiesBody.application.new_session).toContain("realtime.speech_eagerness");
      const personaCapabilities = await fetch(`${base}/settings/capabilities`, { headers });
      const kateVoices = [
        {
          id: "voice_6b268b111f54819186c1060a73ff5165",
          label: "Velvet Alto",
          outputGainDb: 6,
        },
        { id: "marin", label: "Marin" },
        { id: "gleam", label: "Gleam (North American)" },
        { id: "coral", label: "Coral (North American)" },
        { id: "sage", label: "Sage (North American)" },
        { id: "shimmer", label: "Shimmer (North American)" },
        { id: "delta", label: "Delta (Southern US)" },
        { id: "halo", label: "Halo (British)" },
        { id: "willow", label: "Willow (Irish)" },
        { id: "pearl", label: "Pearl (Australian)" },
        { id: "quartz", label: "Quartz (Australian)" },
      ];
      const personas = loadBundledPersonas();
      const revisionOf = (id: string) => personas.get(id).revision;
      expect((await personaCapabilities.json()).personas).toEqual([
        expect.objectContaining({
          id: "kate-public",
          revision: revisionOf("kate-public"),
          language: "en",
          audience: "public",
          voices: kateVoices,
        }),
        expect.objectContaining({
          id: "marta",
          revision: revisionOf("marta"),
          language: "es-ES",
          voices: [
            { id: "senda", label: "Senda", outputGainDb: 3.5 },
            {
              id: "voice_6b2692dbdc8c8191b159fadfaa537ca6",
              label: "Valencia Terciopelo",
            },
            {
              id: "voice_6b2495e7072081918a470e776700814c",
              label: "Madrid Viva",
              outputGainDb: 5.5,
            },
            { id: "voice_6b249545b0e881918315b31f2c7ba90b", label: "Norte Clara" },
          ],
        }),
        expect.objectContaining({
          id: "marta-public",
          revision: revisionOf("marta-public"),
          language: "es-ES",
          audience: "public",
          voices: [
            {
              id: "voice_6b267cbb89148191be1c6856d634b638",
              label: "Elena Madrid",
              outputGainDb: 5.5,
            },
            {
              id: "voice_6b2495e7072081918a470e776700814c",
              label: "Madrid Viva",
              outputGainDb: 5.5,
            },
            { id: "senda", label: "Senda", outputGainDb: 3.5 },
            {
              id: "voice_6b2692dbdc8c8191b159fadfaa537ca6",
              label: "Valencia Terciopelo",
            },
            { id: "voice_6b249545b0e881918315b31f2c7ba90b", label: "Norte Clara" },
          ],
        }),
        expect.objectContaining({
          id: "renata",
          revision: revisionOf("renata"),
          voices: [
            {
              id: "voice_6b3305bc96b48191b9e3161f76fea45b",
              label: "Firenze Viva",
              outputGainDb: 4,
            },
          ],
        }),
        expect.objectContaining({
          id: "renata-public",
          revision: revisionOf("renata-public"),
          audience: "public",
        }),
        expect.objectContaining({
          id: "sky",
          revision: revisionOf("sky"),
          voices: kateVoices,
        }),
      ]);
      const defaults = await fetch(`${base}/settings/defaults`, { headers });
      expect(await defaults.json()).toEqual({ revision: 1, settings: DEFAULT_VOICE_SETTINGS });
      const conflict = await fetch(`${base}/settings/defaults`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ expectedRevision: 0, settings: DEFAULT_VOICE_SETTINGS }),
      });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: { code: "revision_conflict" } });
      const session = await fetch(`${base}/sessions/settings-session/settings`, { headers });
      expect(session.status).toBe(200);
      expect(await session.json()).toMatchObject({
        desiredRevision: 1,
        appliedRevision: 1,
        state: "applied",
        desired: DEFAULT_VOICE_SETTINGS,
      });
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("refuses a public persona for the owner's own conversations", async () => {
    const ledger = t3Ledger();
    const service = createControlService({ ledger });
    try {
      const refused = await fetch(`http://127.0.0.1:${service.port}/v1/settings/defaults`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: 1,
          settings: { ...DEFAULT_VOICE_SETTINGS, persona_id: "kate-public" },
        }),
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: { message: "Kate (Public) is only for phone calls with other people" },
      });
      expect(ledger.defaultSettings()).toEqual({ revision: 1, settings: DEFAULT_VOICE_SETTINGS });
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("validates Marta's persona voices on PATCH /v1/settings/defaults", async () => {
    const ledger = t3Ledger();
    const service = createControlService({
      ledger,
      authenticate: (request) => request.headers.get("authorization") === "Bearer test",
    });
    const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
    try {
      const url = `http://127.0.0.1:${service.port}/v1/settings/defaults`;
      const voice = "voice_6b249545b0e881918315b31f2c7ba90b";
      const marta = {
        ...DEFAULT_VOICE_SETTINGS,
        persona_id: "marta",
        realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, voice },
      };
      const accepted = await fetch(url, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ expectedRevision: 1, settings: marta }),
      });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ revision: 2, settings: marta });
      for (const disallowed of ["marin", "voice_deadbeef"]) {
        const rejected = await fetch(url, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            expectedRevision: 2,
            settings: {
              ...marta,
              realtime: { ...marta.realtime, voice: disallowed },
            },
          }),
        });
        expect(rejected.status).toBe(400);
      }
      expect(ledger.defaultSettings()).toEqual({ revision: 2, settings: marta });
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("serves active Brain capabilities from the provider catalog even with T3 offline and removes /v1/settings/operator-driver", async () => {
    const ledger = new Ledger(":memory:");
    const deepseek = brainChoice({
      provider: "fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    });
    const terra = brainChoice({ provider: "openai-codex", model: "gpt-6.1-terra" });
    const chat = { choices: [terra], unconnected: [] };
    const service = createControlService({
      ledger,
      brainChoices: () => [deepseek, terra],
      modelUses: () => ({ chat }),
      authenticate: (request) => {
        const value = request.headers.get("authorization");
        if (value === "Bearer device") return { kind: "device", deviceId: "android-driver" };
        return value === "Bearer test";
      },
    });
    const headers = { Authorization: "Bearer test", "Content-Type": "application/json" };
    const base = `http://127.0.0.1:${service.port}/v1`;
    try {
      expect((await fetch(`${base}/settings/operator-driver`, { headers })).status).toBe(404);
      const legacyCapabilities = (await (
        await fetch(`${base}/settings/capabilities`, { headers })
      ).json()) as Record<string, unknown>;
      expect("brain" in legacyCapabilities).toBe(false);
      expect(settingsCapabilitiesSchema.parse(legacyCapabilities).operator.available).toBe(false);
      const capabilities = settingsCapabilitiesSchema.parse(
        await (await fetch(`${base}/settings/capabilities?includeBrain=1`, { headers })).json(),
      );
      expect(capabilities.operator.available).toBe(false);
      expect(capabilities.brain).toEqual({
        provider: "fireworks",
        provider_label: "Fireworks",
        model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
        model_label: "DeepSeek V4.1 Flash",
        effort: {
          id: "reasoningEffort",
          values: ["none", "low", "high", "max"],
          default: "high",
        },
      });
      expect("brains" in capabilities).toBe(false);

      const defaults = ledger.defaultSettings();
      const operator = withBrainChoice(defaults.settings.operator, terra.model, "priority");
      ledger.updateDefaultSettings(defaults.revision, { ...defaults.settings, operator });
      const offered = settingsCapabilitiesSchema.parse(
        await (
          await fetch(`${base}/settings/capabilities?includeBrain=1&brainChoices=1`, { headers })
        ).json(),
      );
      expect(offered.brain?.model).toBe(terra.model);
      expect(offered.brains).toEqual([deepseek, terra]);
      // An app that does not ask for the chat's choice would refuse fields it does not know.
      expect("chat" in offered).toBe(false);
      const query = "includeBrain=1&brainChoices=1&chatChoices=1";
      const asked = await fetch(`${base}/settings/capabilities?${query}`, { headers });
      expect(settingsCapabilitiesSchema.parse(await asked.json()).chat).toEqual(chat);
      const device = { Authorization: "Bearer device" };
      expect((await fetch(`${base}/settings/defaults`, { headers: device })).status).toBe(200);
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test.each([
    [undefined, undefined],
    ["3", undefined],
    ["4", 4],
  ] as const)(
    "negotiates the OpenAI data channel with requested ID %s",
    async (requested, expected) => {
      const service = createControlService({});
      try {
        const inbox = await SocketInbox.open(
          `ws://127.0.0.1:${service.port}/v1/control`,
          requested ? { "X-Overseer-OpenAI-Dcid": requested } : undefined,
        );
        inbox.socket.send(
          JSON.stringify({
            type: "start",
            sessionId: "session-1",
            provider: "openai",
            owner: "desktop",
          }),
        );
        const session = await inbox.next("session");
        expect(session.openaiDataChannelId).toBe(expected);
        inbox.socket.close();
      } finally {
        await service.close();
      }
    },
  );

  test("authenticates and validates daemon-owned OpenAI call lifecycle", async () => {
    const requests: unknown[] = [];
    const ended: unknown[] = [];
    const service = createControlService({
      authenticate: (request) => request.headers.get("authorization") === "Bearer test",
      createOpenAiCall: async (request) => {
        requests.push(request);
        return { answerSdp: "v=0\r\nanswer" };
      },
      endOpenAiCall: (request) => {
        ended.push(request);
        return { closed: ended.length === 1 };
      },
    });
    try {
      const url = `http://127.0.0.1:${service.port}/v1/openai/calls`;
      expect(
        (
          await fetch(url, {
            method: "POST",
            body: JSON.stringify({ sessionId: "session-1", connectionEpoch: 1, sdp: "v=0" }),
          })
        ).status,
      ).toBe(401);
      const invalid = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1", connectionEpoch: 0, sdp: "invalid" }),
      });
      expect(invalid.status).toBe(400);
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1", connectionEpoch: 2, sdp: "v=0\r\noffer" }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ answerSdp: "v=0\r\nanswer" });
      expect(requests).toEqual([
        { sessionId: "session-1", connectionEpoch: 2, sdp: "v=0\r\noffer" },
      ]);
      expect((await fetch(url, { method: "DELETE", body: "{}" })).status).toBe(401);
      const invalidEnd = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1", connectionEpoch: 0 }),
      });
      expect(invalidEnd.status).toBe(400);
      const end = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "session-1", connectionEpoch: 2 }),
      });
      expect(end.status).toBe(200);
      expect(await end.json()).toEqual({ closed: true });
      expect(ended).toEqual([{ sessionId: "session-1", connectionEpoch: 2 }]);

      const oversizedJson = JSON.stringify({
        sessionId: "session-1",
        connectionEpoch: 2,
        sdp: `v=0\r\n${"x".repeat(1_100_000)}`,
      });
      const streamedBody = new ReadableStream<Uint8Array>({
        start(controller) {
          const bytes = new TextEncoder().encode(oversizedJson);
          controller.enqueue(bytes.subarray(0, 32));
          controller.enqueue(bytes.subarray(32));
          controller.close();
        },
      });
      const streamed = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: streamedBody,
        // Bun's fetch requires the explicit streaming opt-in for a ReadableStream body.
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      expect(streamed.status).toBe(413);
      expect(requests).toHaveLength(1);

      const malformed = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: "{not-json",
      });
      expect(malformed.status).toBe(400);

      const offer = { sessionId: "session-1", connectionEpoch: 2, sdp: "v=0" };
      const withChannel = (dcid: unknown) =>
        fetch(url, {
          method: "POST",
          headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
          body: JSON.stringify({ ...offer, dcid }),
        });
      for (const invalidId of [null, "4", 3]) {
        expect((await withChannel(invalidId)).status).toBe(400);
      }
      expect(requests).toHaveLength(1);
      expect((await withChannel(4)).status).toBe(200);
      expect(requests[1]).toEqual({ ...offer, dcid: 4 });
    } finally {
      await service.close();
    }
  });

  test("signaling receives voice tool authority only from its own control principal", async () => {
    const ledger = new Ledger(":memory:");
    const deviceId = crypto.randomUUID();
    const deviceToken = "a".repeat(43);
    enrollTestDevice(ledger, deviceId, deviceToken, "Fixture phone");
    const contexts: unknown[] = [];
    const service = createControlService({
      ledger,
      authenticate: (request) => {
        const token = request.headers.get("authorization");
        if (token === `Bearer ${deviceToken}`) return { kind: "device", deviceId };
        return token === "Bearer fixture-admin";
      },
      prepareSession: async () => ({ commit() {}, rollback() {} }),
      createOpenAiCall: async ({ toolContext }) => {
        contexts.push(toolContext);
        return { answerSdp: "v=0\r\nanswer" };
      },
    });
    const base = `127.0.0.1:${service.port}`;
    const inbox = await SocketInbox.open(`ws://${base}/v1/control`, {
      authorization: `Bearer ${deviceToken}`,
    });
    try {
      const sessionId = "android-tool-owner";
      inbox.socket.send(
        JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "android" }),
      );
      const { connectionEpoch } = await inbox.next("session");
      const signal = (token: string) =>
        fetch(`http://${base}/v1/openai/calls`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, connectionEpoch, sdp: "v=0\r\n" }),
        });
      expect((await signal("fixture-admin")).status).toBe(200);
      expect(contexts).toEqual([undefined]);
      expect((await signal(deviceToken)).status).toBe(200);
      expect(contexts[1]).toMatchObject({
        sessionId,
        connectionEpoch,
        threadGeneration: 1,
        contextEpoch: 1,
      });
    } finally {
      inbox.socket.close();
      await service.close();
      ledger.close();
    }
  });

  test("serves health and commits authenticated websocket commands idempotently", async () => {
    const service = createControlService({
      authenticate: (request) => new URL(request.url).searchParams.get("token") === "test",
      decide: (input) => [
        {
          eventId: `accepted-${input.commandId}`,
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskAccepted",
          taskId: input.taskId ?? input.commandId,
          payload: { title: "Accepted" },
        },
      ],
    });
    try {
      const health = `http://127.0.0.1:${service.port}/health`;
      expect(await (await fetch(health)).json()).toEqual({ ok: true });
      expect((await fetch(health + "?authenticated=1")).status).toBe(401);
      const authenticated = await fetch(health + "?authenticated=1&token=test");
      expect(authenticated.headers.get("cache-control")).toBe("no-store");
      expect(await authenticated.json()).toEqual({ ok: true, authenticated: true });
      expect((await fetch(`http://127.0.0.1:${service.port}/v1/control`)).status).toBe(401);
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control?token=test`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.next("session");
      expect((await inbox.next("event")).event.type).toBe("SessionReady");
      const taskCommand = command(session.connectionEpoch);
      inbox.socket.send(JSON.stringify(taskCommand));
      expect((await inbox.next("event")).event.type).toBe("TaskAccepted");
      expect((await inbox.next("command")).duplicate).toBeFalse();
      inbox.socket.send(JSON.stringify(taskCommand));
      expect((await inbox.next("command")).duplicate).toBeTrue();
      inbox.socket.close();

      const resumed = await SocketInbox.open(
        `ws://127.0.0.1:${service.port}/v1/control?token=test`,
      );
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      await resumed.next("session");
      resumed.socket.send(JSON.stringify({ type: "client.command.lookup", command: taskCommand }));
      expect(await resumed.next("command")).toMatchObject({
        commandId: taskCommand.commandId,
        duplicate: true,
      });
      const missing = command(session.connectionEpoch, "never-dispatched");
      resumed.socket.send(JSON.stringify({ type: "client.command.lookup", command: missing }));
      expect(await resumed.next("error")).toMatchObject({
        commandId: missing.commandId,
        error: { message: expect.stringContaining("No committed receipt") },
      });
      resumed.socket.send(JSON.stringify(taskCommand));
      expect((await resumed.next("command")).duplicate).toBeTrue();
      resumed.socket.send(JSON.stringify(command(session.connectionEpoch, "cmd-stale")));
      expect(await resumed.next("error")).toMatchObject({
        error: { message: expect.stringContaining("Stale connection epoch") },
      });
      resumed.socket.send("not-json");
      expect(await resumed.next("error")).toMatchObject({
        error: { code: "invalid_message" },
      });
      resumed.socket.close();
    } finally {
      await service.close();
    }
  });

  test("a held ledger lock answers a websocket command as retryable, and the retry commits once", async () => {
    const directory = await mkdtemp(join(tmpdir(), "overseer-ws-busy-"));
    const path = join(directory, "ledger.sqlite");
    const ledger = new Ledger(path);
    ledger.database.exec("PRAGMA busy_timeout = 50");
    const service = createControlService({
      ledger,
      authenticate: (request) => new URL(request.url).searchParams.get("token") === "test",
      decide: (input) => [
        {
          eventId: `accepted-${input.commandId}`,
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskAccepted",
          taskId: input.taskId ?? input.commandId,
          payload: { title: "Accepted" },
        },
      ],
    });
    const peer = new Database(path);
    try {
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control?token=test`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.next("session");
      const taskCommand = command(session.connectionEpoch);
      const busy = {
        commandId: taskCommand.commandId,
        error: { code: "unavailable", message: "The ledger is busy" },
      };

      peer.exec("BEGIN EXCLUSIVE");
      inbox.socket.send(JSON.stringify(taskCommand));
      expect(await inbox.next("error")).toMatchObject(busy);
      // Nothing was committed under contention, and the lookup does not have to wait to say so.
      inbox.socket.send(JSON.stringify({ type: "client.command.lookup", command: taskCommand }));
      expect(await inbox.next("error")).toMatchObject({
        commandId: taskCommand.commandId,
        error: {
          code: "invalid_message",
          message: expect.stringContaining("No committed receipt"),
        },
      });
      // A frame that never reaches the ledger is still the client's fault.
      inbox.socket.send("not-json");
      expect(await inbox.next("error")).toMatchObject({ error: { code: "invalid_message" } });
      peer.exec("ROLLBACK");

      // The retry is the first delivery, then a duplicate.
      inbox.socket.send(JSON.stringify(taskCommand));
      expect((await inbox.next("event")).event.type).toBe("TaskAccepted");
      expect((await inbox.next("command")).duplicate).toBeFalse();
      inbox.socket.send(JSON.stringify({ type: "client.command.lookup", command: taskCommand }));
      expect(await inbox.next("command")).toMatchObject({
        commandId: taskCommand.commandId,
        duplicate: true,
      });
      inbox.socket.send(JSON.stringify(taskCommand));
      expect((await inbox.next("command")).duplicate).toBeTrue();
      expect(
        peer
          .query("SELECT count(*) AS n FROM command_receipts WHERE command_id = ?")
          .get(taskCommand.commandId),
      ).toEqual({ n: 1 });
      inbox.socket.close();
    } finally {
      if (peer.inTransaction) peer.exec("ROLLBACK");
      peer.close();
      await service.close();
      ledger.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("streams desktop attachments only through the live authenticated connection fence", async () => {
    const service = createControlService({
      authenticate: (request) => new URL(request.url).searchParams.get("token") === "test",
      decide: (input) => [
        {
          eventId: `accepted-${input.commandId}`,
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskAccepted",
          taskId: input.taskId ?? input.commandId,
          payload: { title: "Accepted" },
        },
      ],
    });
    try {
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control?token=test`, {
        "x-client-id": "attachment-client",
      });
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.next("session");
      await inbox.next("event");
      const endpoint = `http://127.0.0.1:${service.port}/v1/sessions/session-1/attachments?token=test`;
      const upload = await fetch(endpoint, {
        method: "POST",
        headers: {
          "x-client-id": "attachment-client",
          "x-connection-epoch": String(session.connectionEpoch),
          "x-filename": "notes.ts",
          "content-type": "application/octet-stream",
        },
        body: "export const answer = 42;",
      });
      expect(upload.status).toBe(201);
      const uploaded = (await upload.json()) as { attachment: { id: string; mime: string } };
      expect(uploaded.attachment.mime).toBe("text/plain");
      const withAttachment = {
        ...command(session.connectionEpoch),
        payload: { instruction: "go", attachmentIds: [uploaded.attachment.id] },
      };
      inbox.socket.send(JSON.stringify(withAttachment));
      expect((await inbox.next("event")).event.payload.submission.attachments).toHaveLength(1);
      expect((await inbox.next("command")).duplicate).toBeFalse();
      const remove = await fetch(
        `http://127.0.0.1:${service.port}/v1/sessions/session-1/attachments/${uploaded.attachment.id}?token=test`,
        {
          method: "DELETE",
          headers: {
            "x-client-id": "attachment-client",
            "x-connection-epoch": String(session.connectionEpoch),
          },
        },
      );
      expect(remove.status).toBe(400);
      inbox.socket.close();
    } finally {
      await service.close();
    }
  });

  test.each(["desktop", "android"] as const)(
    "admits an authenticated %s upload and binds it to a Brain task",
    async (owner) => {
      const ledger = new Ledger(":memory:");
      ledger.operatorDriver = "brain";
      const deviceId = crypto.randomUUID();
      enrollTestDevice(ledger, deviceId, "b".repeat(43), "Test phone");
      const service = createControlService({
        ledger,
        authenticate: (request) =>
          request.headers.get("authorization") === "Bearer phone"
            ? { kind: "device", deviceId }
            : request.headers.get("authorization") === "Bearer desktop",
        // Started through the ledger, which pins the new generation to the Brain.
        prepareSession: async () => ({ commit() {}, rollback() {} }),
        decide: (input) => [
          {
            eventId: `accepted-${input.commandId}`,
            source: "operator",
            ingestionPolicy: "eligible",
            type: "TaskAccepted",
            taskId: input.taskId ?? input.commandId,
            payload: { title: "Accepted" },
          },
        ],
      });
      const base = `127.0.0.1:${service.port}`;
      const headers: Record<string, string> =
        owner === "android"
          ? { Authorization: "Bearer phone" }
          : { Authorization: "Bearer desktop", "x-client-id": "brain-desktop" };
      try {
        const inbox = await SocketInbox.open(`ws://${base}/v1/control`, headers);
        inbox.socket.send(
          JSON.stringify({ type: "start", sessionId: "session-1", provider: "openai", owner }),
        );
        const session = await inbox.next("session");
        await inbox.next("event");
        expect(ledger.operatorGeneration("session-1")?.driver).toBe("brain");
        if (owner === "android") {
          // Visits and calls also check the socket without subscribing to phone alerts.
          inbox.socket.send(JSON.stringify({ type: "control.check" }));
          expect((await inbox.next()).type).toBe("control.alive");
        }
        const idleTimeout = spyOn(service.server, "timeout");
        const upload = await fetch(`http://${base}/v1/sessions/session-1/attachments`, {
          method: "POST",
          headers: {
            ...headers,
            "x-connection-epoch": String(session.connectionEpoch),
            "x-filename": "notes.txt",
            ...(owner === "android" && { "x-upload-heartbeat": "1" }),
          },
          body: "synthetic notes",
        });
        expect(upload.status).toBe(201);
        expect(idleTimeout).toHaveBeenCalledWith(expect.any(Request), 120);
        if (owner === "android") expect((await inbox.next()).type).toBe("control.alive");
        const { attachment } = (await upload.json()) as { attachment: { id: string } };

        const withFile = {
          ...command(session.connectionEpoch, "with-file"),
          source: owner,
          payload: { instruction: "Summarize", attachmentIds: [attachment.id] },
        };
        inbox.socket.send(JSON.stringify(withFile));
        expect((await inbox.next("event")).event.payload.submission).toMatchObject({
          text: "Summarize",
          attachments: [{ id: attachment.id, filename: "notes.txt", mime: "text/plain" }],
        });
        expect(await inbox.next("command")).toMatchObject({
          commandId: "with-file",
          duplicate: false,
        });
        expect(ledger.attachmentRecord(attachment.id)?.boundCommandId).toBe("with-file");
        inbox.socket.close();
      } finally {
        await service.close();
        ledger.close();
      }
    },
  );

  test("assistant scene polls require the same enrolled phone, connection epoch and call", async () => {
    const ledger = new Ledger(":memory:");
    const deviceId = crypto.randomUUID(),
      callId = crypto.randomUUID();
    enrollTestDevice(ledger, deviceId, "p".repeat(43), "Phone");
    const host = new VoiceScenes(
      { callTool: unavailable, callReadOnlyTool: unavailable },
      () => true,
    );
    const service = createControlService({
      ledger,
      authenticate: (req) =>
        req.headers.has("admin")
          ? { kind: "admin" }
          : { kind: "device", deviceId: req.headers.get("device") ?? deviceId },
      prepareSession: async () => ({ commit() {}, rollback() {} }),
      voiceScenes: (session, epoch, owner, call) =>
        session === "voice" && owner === "android" && call === callId ? host : undefined,
    });
    try {
      const base = "127.0.0.1:" + service.port;
      const client = await SocketInbox.open("ws://" + base + "/v1/control", {});
      client.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice",
          voiceCallId: callId,
          owner: "android",
          provider: "openai",
          callLocality: 1,
          callDevice: { kind: "phone", name: "Test" },
        }),
      );
      const { connectionEpoch: epoch } = await client.next("session");
      const surfaceId = crypto.randomUUID();
      const post = (extra = {}, headers: Record<string, string> = {}) =>
        fetch("http://" + base + "/v1/assistant/scene", {
          method: "POST",
          headers,
          body: JSON.stringify({
            sessionId: "voice",
            epoch,
            callId,
            surfaceId,
            event: { type: "poll" },
            ...extra,
          }),
        });
      expect((await post({}, { admin: "1" })).status).toBe(403);
      expect((await post({}, { device: crypto.randomUUID() })).status).toBe(403);
      expect((await post({ epoch: epoch + 1 })).status).toBe(403);
      expect((await post({ callId: crypto.randomUUID() })).status).toBe(403);
      expect((await post({ event: { type: "send_scene" } })).status).toBe(400);
      expect((await post()).status).toBe(409);
      expect((await post({ event: { type: "open", generation: 1 } })).status).toBe(200);
      expect((await post({ surfaceId: crypto.randomUUID() })).status).toBe(409);
      expect(await (await post()).json()).toEqual({ idle: true });
      client.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("silent iPad threads retain the device label and hear of the actions of her phone", async () => {
    const ledger = new Ledger(":memory:");
    const deviceId = crypto.randomUUID();
    enrollTestDevice(ledger, deviceId, "p".repeat(43), "Tablet");
    const service = createControlService({
      ledger,
      authenticate: () => ({ kind: "device", deviceId }),
      prepareSession: async () => ({ commit() {}, rollback() {} }),
    });
    try {
      const client = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {});
      client.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "tablet-chat",
          owner: "android",
          provider: "openai",
          callDevice: { kind: "ipad", name: "Tablet" },
        }),
      );
      await client.next("session");
      const context = service.conversationDeviceContext("tablet-chat");
      expect(context).toContain("iPad (iPadOS)");
      expect(context).toContain("find_nearby_place");
      expect(context).toContain("find_android_intents");
      client.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("typed chat knows the local time of the device in use and follows it to another zone", async () => {
    const ledger = new Ledger(":memory:");
    const deviceId = crypto.randomUUID();
    enrollTestDevice(ledger, deviceId, "p".repeat(43), "Phone");
    const service = createControlService({
      ledger,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer phone"
          ? { kind: "device", deviceId }
          : { kind: "admin" },
      prepareSession: async () => ({ commit() {}, rollback() {} }),
    });
    const connect = async (sessionId: string, owner: string, callDevice: object) => {
      const client = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
        Authorization: owner === "android" ? "Bearer phone" : "Bearer admin",
      });
      client.socket.send(
        JSON.stringify({ type: "start", sessionId, owner, provider: "openai", callDevice }),
      );
      await client.next("session");
      return client;
    };
    const clock = (sessionId: string) => service.conversationDeviceContext(sessionId, "brain");
    try {
      const phone = await connect("phone-chat", "android", {
        kind: "phone",
        name: "Phone",
        timeZone: "America/New_York",
      });
      const mac = await connect("mac-chat", "desktop", {
        kind: "desktop",
        name: "Mac",
        timeZone: "Europe/Madrid",
      });
      expect(clock("mac-chat")).toContain("Time zone: Europe/Madrid (UTC+0");
      expect(clock("phone-chat")).toContain("Time zone: America/New_York (UTC-0");
      expect(clock("phone-chat")).not.toContain("Phone.");

      mac.socket.send(JSON.stringify({ type: "device.time_zone", timeZone: "Not/AZone" }));
      mac.socket.send(JSON.stringify({ type: "device.time_zone", timeZone: "Asia/Tokyo" }));
      await until(() => clock("mac-chat").includes("Asia/Tokyo"), "the new time zone");
      expect(clock("mac-chat")).toContain("Time zone: Asia/Tokyo (UTC+09:00).");
      phone.socket.close();
      mac.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("watch calls receive local context and validated mid-call motion updates", async () => {
    const ledger = new Ledger(":memory:");
    const deviceId = crypto.randomUUID();
    enrollTestDevice(ledger, deviceId, "p".repeat(43), "Watch");
    const motions: Array<{
      sessionId: string;
      epoch: number;
      motion: unknown;
    }> = [];
    const service = createControlService({
      ledger,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer watch"
          ? { kind: "device", deviceId }
          : { kind: "admin" },
      onCallMotion: (sessionId, connectionEpoch, motion) =>
        motions.push({ sessionId, epoch: connectionEpoch, motion }),
      prepareSession: async () => ({ commit() {}, rollback() {} }),
    });
    const base = `127.0.0.1:${service.port}`;
    try {
      const observedAt = new Date().toISOString();
      const since = new Date(Date.now() - 12 * 60_000).toISOString();
      const motion = { activity: "walking" as const, since, observedAt };
      const voiceCallId = crypto.randomUUID();
      const watch = await SocketInbox.open(`ws://${base}/v1/control`, {
        Authorization: "Bearer watch",
      });
      watch.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "watch-call",
          provider: "openai",
          owner: "android",
          voiceCallId,
          callDevice: { kind: "watch", name: "Watch" },
          callLocality: 1,
        }),
      );
      const session = await watch.next("session");
      await watch.next("event");
      const epoch = session.connectionEpoch as number;

      const locality = service.callLocality("watch-call", epoch);
      const action = await watch.next("phone.action");
      expect(action.action).toEqual({ kind: "local_context" });
      watch.socket.send(
        JSON.stringify({
          type: "phone.result",
          sessionId: "watch-call",
          connectionEpoch: epoch,
          requestId: action.requestId,
          result: { status: "local_context", motion },
        }),
      );
      expect(await locality).toEqual({ motion });

      const fence = async (inbox: SocketInbox) => {
        inbox.socket.send("not-json");
        await inbox.next("error");
      };
      const sendMotion = (inbox: SocketInbox, message: Record<string, unknown>) =>
        inbox.socket.send(JSON.stringify({ type: "call.motion", ...message }));

      const cycling = { activity: "cycling", since, observedAt };
      sendMotion(watch, {
        sessionId: "watch-call",
        connectionEpoch: epoch,
        motion: cycling,
      });
      await fence(watch);
      expect(motions).toEqual([
        {
          sessionId: "watch-call",
          epoch,
          motion: { activity: "cycling", since, observedAt },
        },
      ]);

      // Wrong epoch, wrong session, invalid activity, stale/future observations, and a
      // device-only signal from an admin connection are ignored.
      sendMotion(watch, {
        sessionId: "watch-call",
        connectionEpoch: epoch + 1,
        motion: motion,
      });
      sendMotion(watch, {
        sessionId: "other-session",
        connectionEpoch: epoch,
        motion: motion,
      });
      sendMotion(watch, {
        sessionId: "watch-call",
        connectionEpoch: epoch,
        motion: { ...motion, activity: "flying" },
      });
      sendMotion(watch, {
        sessionId: "watch-call",
        connectionEpoch: epoch,
        motion: { ...motion, observedAt: new Date(Date.now() + 10 * 60_000).toISOString() },
      });
      sendMotion(watch, {
        sessionId: "watch-call",
        connectionEpoch: epoch,
        motion: { ...motion, observedAt: new Date(Date.now() - 45 * 60_000).toISOString() },
      });
      await fence(watch);

      const noLocality = await SocketInbox.open(`ws://${base}/v1/control`, {
        Authorization: "Bearer watch",
      });
      noLocality.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "watch-no-locality",
          provider: "openai",
          owner: "android",
        }),
      );
      const noLocalitySession = await noLocality.next("session");
      const noLocalityEpoch = noLocalitySession.connectionEpoch as number;
      expect(await service.callLocality("watch-no-locality", noLocalityEpoch)).toBeUndefined();
      sendMotion(noLocality, {
        sessionId: "watch-no-locality",
        connectionEpoch: noLocalityEpoch,
        motion,
      });
      await fence(noLocality);

      const desktop = await SocketInbox.open(`ws://${base}/v1/control`);
      desktop.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "desktop-motion",
          provider: "openai",
          owner: "desktop",
          desktopMapActions: 1,
          callLocality: 1,
        }),
      );
      const desktopSession = await desktop.next("session");
      sendMotion(desktop, {
        sessionId: "desktop-motion",
        connectionEpoch: desktopSession.connectionEpoch,
        motion,
      });
      await fence(desktop);

      expect(motions).toEqual([
        {
          sessionId: "watch-call",
          epoch,
          motion: { activity: "cycling", since, observedAt },
        },
      ]);
      watch.socket.close();
      noLocality.socket.close();
      desktop.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test.each(["android", "desktop"] as const)(
    "delivers Brain actions to the current capable %s owner, or else to a paired phone",
    async (owner) => {
      const ledger = new Ledger(":memory:");
      const deviceId = crypto.randomUUID();
      const sessionId = "phone-test";
      enrollTestDevice(ledger, deviceId, "p".repeat(43), "Test phone");
      const service = createControlService({
        ledger,
        activeToolDispatches: () => [activeDeviceTask()],
        authenticate: (request) =>
          request.headers.get("authorization") === "Bearer phone"
            ? { kind: "device", deviceId }
            : request.headers.get("authorization") === "Bearer desktop",
        prepareSession: async () => ({ commit() {}, rollback() {} }),
      });
      const base = `127.0.0.1:${service.port}`;
      const tools = () => deviceBinding(service, sessionId);
      const call = () => invokeDevice(tools(), "open_link", { url: "https://example.org/" });
      const connect = async (
        session: string,
        type: "start" | "resume",
        clientOwner: "android" | "desktop",
        modern = true,
        intentActions = true,
      ) => {
        const client = await SocketInbox.open(`ws://${base}/v1/control`, {
          Authorization: clientOwner === "android" ? "Bearer phone" : "Bearer desktop",
        });
        client.socket.send(
          JSON.stringify({
            type,
            sessionId: session,
            provider: "openai",
            owner: clientOwner,
            ...(modern
              ? {
                  [clientOwner === "android" ? "phoneActions" : "desktopMapActions"]: 1,
                  callLocality: 1,
                  ...(intentActions ? { intentActions: 1 } : {}),
                }
              : {}),
          }),
        );
        await client.next("session");
        await client.next("event");
        return client;
      };
      try {
        const client = await connect(sessionId, "start", owner);
        const other = await connect(
          "other-session",
          "start",
          owner === "android" ? "desktop" : "android",
        );
        expect(
          deviceBinding(service, sessionId, "read-only")?.tools.some((t) => t.name === "open_link"),
        ).toBeFalse();
        expect(
          deviceBinding(service, sessionId, "user", false, true)?.tools.some(
            (t) => t.name === "open_link",
          ),
        ).toBeFalse();
        expect(
          deviceBinding(service, sessionId, "read-only", true)?.tools.some(
            (t) => t.name === "open_link",
          ),
        ).toBeTrue();
        const id = crypto.randomUUID();
        const intentCall = (name: string, args: Record<string, unknown>) =>
          invokeDevice(tools(), name, args);
        const find = () => intentCall("find_android_intents", { app: "Music" });
        const cancel = () => intentCall("cancel_after_call_playback", {});
        const run = () =>
          intentCall("run_android_intent", {
            candidateId: id,
            mediaType: "playlist",
            query: "My Mix",
          });
        const intentNames = async () => {
          return tools()!
            .tools.map((tool: { name: string }) => tool.name)
            .filter(
              (name: string) =>
                name.includes("android_intent") || name === "cancel_after_call_playback",
            );
        };
        const everyIntent = [
          "find_android_intents",
          "run_android_intent",
          "cancel_after_call_playback",
        ];
        expect(await intentNames()).toEqual(everyIntent);
        expect(service.conversationDeviceContext(sessionId)).toContain("find_android_intents");
        /** The paired phone does what a computer cannot. */
        const onPhone = async (pending: Promise<unknown>, action: object, result: object) => {
          const { requestId, ...request } = await other.next("phone.action");
          expect(request).toMatchObject({ sessionId: "other-session", action });
          const { connectionEpoch } = request;
          other.socket.send(
            JSON.stringify({
              type: "phone.result",
              sessionId: "other-session",
              connectionEpoch,
              requestId,
              result,
            }),
          );
          expect(await pending).toEqual({ ...result, device: "paired_phone" });
        };
        if (owner === "android") {
          const reply = async (pending: Promise<unknown>, action: object, result: object) => {
            const request = await client.next("phone.action");
            expect(request.action).toEqual(action);
            client.socket.send(
              JSON.stringify({
                type: "phone.result",
                sessionId,
                connectionEpoch: request.connectionEpoch,
                requestId: request.requestId,
                result,
              }),
            );
            return pending;
          };
          const discover = { kind: "find_intents", app: "Music" };
          const candidate = {
            id,
            app: "Music",
            label: "Play",
            action: "play_from_search",
            description: "Request playback",
          };
          for (const candidates of [[], [candidate]]) {
            const result = { status: "intents", candidates };
            expect(await reply(find(), discover, result)).toMatchObject(result);
          }
          for (const candidates of [
            [{ ...candidate, id: "invalid" }],
            [{ ...candidate, action: "other" }],
            [{ ...candidate, description: "x".repeat(321) }],
            Array.from({ length: 33 }, () => candidate),
          ]) {
            expect(await reply(find(), discover, { status: "intents", candidates })).toMatchObject({
              status: "unavailable",
            });
          }
          for (const status of [
            "requested",
            "after_call",
            "opened",
            "awaiting_tap",
            "unavailable",
            "playing",
            "cancelled",
          ]) {
            const result = await reply(
              run(),
              { kind: "run_intent", candidateId: id, mediaType: "playlist", query: "My Mix" },
              { status },
            );
            const rejected = status === "playing" || status === "cancelled";
            expect(result).toMatchObject({
              status: rejected ? "unavailable" : status,
            });
          }
          for (const status of ["cancelled", "unavailable", "after_call", "requested", "opened"]) {
            expect(
              await reply(cancel(), { kind: "cancel_after_call_playback" }, { status }),
            ).toMatchObject({
              status: status === "cancelled" ? "cancelled" : "unavailable",
            });
          }
        } else {
          const found = { status: "intents", candidates: [] };
          await onPhone(find(), { kind: "find_intents", app: "Music" }, found);
          await onPhone(run(), { kind: "run_intent", candidateId: id }, { status: "requested" });
          await onPhone(cancel(), { kind: "cancel_after_call_playback" }, { status: "cancelled" });
        }

        const response = call();
        const action = await client.next("phone.action");
        expect(action).toMatchObject({
          sessionId,
          connectionEpoch: 1,
          action: { kind: "open_link", url: "https://example.org/" },
        });
        const receipt = {
          type: "phone.result",
          sessionId,
          connectionEpoch: 1,
          requestId: action.requestId,
        };
        expect(await other.hasQueued("phone.action")).toBe(false);
        other.socket.send(JSON.stringify({ ...receipt, result: { status: "unavailable" } }));
        // Wait for the other socket to process its receipt before the owner replies.
        other.socket.send("not-json");
        await other.next("error");
        client.socket.send(JSON.stringify({ ...receipt, result: { status: "opened" } }));
        expect(await response).toEqual({ status: "opened" });

        const locality = service.callLocality(sessionId, 1);
        const request = await client.next("phone.action");
        expect(request.action).toEqual({ kind: "local_context" });
        const observedAt = new Date().toISOString();
        client.socket.send(
          JSON.stringify({
            ...receipt,
            requestId: request.requestId,
            result: {
              status: "local_context",
              locality: "Test City",
              observedAt,
              latitude: 1.23456,
              longitude: 2.34567,
              weatherCenter: { latitude: 1.23456, longitude: 2.34567 },
            },
          }),
        );
        expect(await locality).toEqual({
          locality: "Test City",
          observedAt,
          weatherCenter: { latitude: 1.2, longitude: 2.3 },
        });

        const interrupted = call();
        await client.next("phone.action");
        expect(service.conversationDeviceContext(sessionId)).toContain(
          owner === "android" ? "Android phone" : "desktop computer",
        );
        expect(service.conversationDeviceContext(sessionId)).toContain(
          "find_nearby_place without a center",
        );
        const olderClient = await connect(sessionId, "resume", owner, false);
        const link = { url: "https://example.org/" };
        expect(await interrupted).toBeUndefined();
        expect(await service.callLocality(sessionId, 2)).toBeUndefined();
        // An app without a screen for her leaves the paired phone, or the link itself.
        if (owner === "desktop")
          await onPhone(call(), { kind: "open_link", ...link }, { status: "awaiting_tap" });
        else expect(await call()).toMatchObject({ status: "unavailable", ...link });
        expect(await olderClient.hasQueued("phone.action")).toBe(false);
        if (owner === "android") {
          const previousVersion = await connect(sessionId, "resume", owner, true, false);
          expect(await intentNames()).toEqual(everyIntent);
          for (const intent of [find, run, cancel])
            expect(await intent()).toMatchObject({ status: "unavailable" });
          expect(await previousVersion.hasQueued("phone.action")).toBe(false);
        }
        for (const nextOwner of ["none", owner === "android" ? "desktop" : "android"] as const) {
          const capable = await connect(sessionId, "resume", owner);
          const pending = call();
          const current = await capable.next("phone.action");
          ledger.appendEvent(sessionId, current.connectionEpoch, {
            eventId: `owner-change-${nextOwner}`,
            source: "system",
            ingestionPolicy: "eligible",
            type: "SessionOwnerChanged",
            payload: { owner: nextOwner },
          });
          capable.socket.send(
            JSON.stringify({
              ...receipt,
              connectionEpoch: current.connectionEpoch,
              requestId: current.requestId,
              result: { status: "opened" },
            }),
          );
          expect(await pending).toBeUndefined();
          expect(await call()).toBeUndefined();
          expect(await capable.hasQueued("phone.action")).toBe(false);
          if (nextOwner === "none")
            expect(service.conversationDeviceContext(sessionId)).toContain(
              "no current conversation device",
            );
        }
      } finally {
        await service.close();
        ledger.close();
      }
    },
  );

  test("a delayed resume does not cancel a newer connection’s pending action", async () => {
    const ledger = new Ledger(":memory:");
    const sessionId = "delayed-resume";
    ledger.startSessionConnection(sessionId, "openai", "desktop");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let firstResume = true;
    const service = createControlService({
      ledger,
      activeToolDispatches: () => [activeDeviceTask()],
      prepareSession: async () => ({
        async commit() {
          if (firstResume) {
            firstResume = false;
            entered.resolve();
            await release.promise;
          }
        },
        rollback() {},
      }),
    });
    const base = `127.0.0.1:${service.port}`;
    const resume = async () => {
      const client = await SocketInbox.open(`ws://${base}/v1/control`);
      client.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId,
          provider: "openai",
          owner: "desktop",
          desktopMapActions: 1,
        }),
      );
      return client;
    };
    try {
      const delayed = await resume();
      await entered.promise;
      const current = await resume();
      expect((await current.next("session")).connectionEpoch).toBe(3);
      const response = invokeDevice(deviceBinding(service, sessionId), "open_link", {
        url: "https://example.org/",
      });
      const action = await current.next("phone.action");
      release.resolve();
      expect((await delayed.next("error")).error.message).toContain("Stale connection epoch 2");
      current.socket.send(
        JSON.stringify({
          type: "phone.result",
          sessionId,
          connectionEpoch: action.connectionEpoch,
          requestId: action.requestId,
          result: { status: "opened" },
        }),
      );
      expect(await response).toEqual({ status: "opened" });
    } finally {
      release.resolve();
      await service.close();
      ledger.close();
    }
  });

  test("allows an enrolled Android owner to upload and replay media while rejecting another device", async () => {
    const ledger = t3Ledger();
    const owner = "0f6f2a8e-5d1c-4f3b-9a7e-2c4d6b8a1e3f";
    enrollTestDevice(ledger, owner, "c".repeat(43), "Phone");
    const service = createControlService({
      ledger,
      authenticate: (request) => {
        const token = request.headers.get("authorization");
        if (token === "Bearer phone") return { kind: "device", deviceId: owner };
        if (token === "Bearer other") return { kind: "device", deviceId: "other" };
        return false;
      },
      prepareSession: async (session) => ({
        // The session's thread exists, as it does once its first delegation created it.
        commit() {
          if (session.mode === "start")
            ledger.bindOperatorThread(sessionBinding(session.sessionId));
        },
        rollback() {},
      }),
      decide: (input) => [
        {
          eventId: "submitted-android",
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskAccepted",
          taskId: input.taskId,
          payload: { title: "Media" },
        },
      ],
    });
    const base = `127.0.0.1:${service.port}`;
    const sessionId = "session-1";
    const headers = { Authorization: "Bearer phone" };
    try {
      const inbox = await SocketInbox.open(`ws://${base}/v1/control`, headers);
      inbox.socket.send(
        JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "android" }),
      );
      const session = await inbox.next("session");
      await inbox.next("event");
      const endpoint = `http://${base}/v1/sessions/${sessionId}`;
      const response = await fetch(endpoint + "/attachments", {
        method: "POST",
        headers: {
          ...headers,
          "x-connection-epoch": String(session.connectionEpoch),
          "x-filename-encoded": encodeURIComponent("séance.wav"),
        },
        body: Buffer.from("RIFFabcdWAVEtest"),
      });
      expect(response.status).toBe(201);
      const { attachment } = (await response.json()) as {
        attachment: { id: string; filename: string; mime: string };
      };
      expect(attachment).toMatchObject({ filename: "séance.wav", mime: "audio/wav" });
      const assetUrl = endpoint + "/assets/" + attachment.id;
      expect((await fetch(assetUrl, { headers })).status).toBe(404);
      inbox.socket.send(
        JSON.stringify({
          ...command(session.connectionEpoch),
          source: "android",
          payload: { instruction: "Listen", attachmentIds: [attachment.id] },
        }),
      );
      expect((await inbox.next("event")).event.payload.submission.attachments[0].id).toBe(
        attachment.id,
      );
      expect(
        await (await fetch(assetUrl, { headers: { ...headers, Range: "bytes=-4" } })).text(),
      ).toBe("test");
      expect((await fetch(assetUrl, { headers: { Authorization: "Bearer other" } })).status).toBe(
        404,
      );
      expect((await fetch(assetUrl)).status).toBe(401);
      inbox.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("binds deletion preview and execution to the authenticated websocket client", async () => {
    const ledger = t3Ledger();
    startBoundSession(ledger, "session-1", "openai", "desktop", {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "opencode-1",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    });
    const actors: string[] = [];
    const service = createControlService({
      ledger,
      authenticate: (request) => request.headers.get("authorization") === "Bearer test",
      executeDeletion: async (input, actorId) => {
        actors.push(actorId);
        const prepared = ledger.prepareDeletion(input, actorId);
        for (const target of prepared.operation.targets)
          ledger.recordDeletionTargetResult(
            prepared.operation.deletionOperationId,
            target.opencodeSessionId,
            { state: "verified-absent" },
          );
        return ledger.finalizeDeletion(prepared.operation.deletionOperationId);
      },
    });
    const headers = { Authorization: "Bearer test", "x-client-id": "desktop-client" };
    try {
      const catalogBefore = await fetch(`http://127.0.0.1:${service.port}/v1/sessions`, {
        headers,
      });
      expect(await catalogBefore.json()).toMatchObject({
        sessions: [{ sessionId: "session-1", threadGeneration: 1, contextEpoch: 1 }],
      });
      const missingActor = await fetch(
        `http://127.0.0.1:${service.port}/v1/history/deletion-previews`,
        {
          method: "POST",
          headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
          body: JSON.stringify({ scope: { kind: "session", sessionId: "session-1" } }),
        },
      );
      expect(missingActor.status).toBe(400);
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, headers);
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.next("session");
      await inbox.next("event");
      const response = await fetch(
        `http://127.0.0.1:${service.port}/v1/history/deletion-previews`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ scope: { kind: "session", sessionId: "session-1" } }),
        },
      );
      const preview = (await response.json()) as { confirmationToken: string };
      inbox.socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "session-1",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "delete-event",
          commandId: "delete-command",
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "HistoryDeleteSession",
          payload: {
            targetSessionId: "session-1",
            confirmationToken: preview.confirmationToken,
          },
        }),
      );
      expect(await inbox.next("command")).toMatchObject({
        commandId: "delete-command",
        outcome: { status: "succeeded", deletion: { state: "finalized", targetCount: 1 } },
      });
      expect(actors).toEqual(["desktop-client"]);
      const catalogAfter = await fetch(`http://127.0.0.1:${service.port}/v1/sessions`, {
        headers,
      });
      expect(await catalogAfter.json()).toEqual({ sessions: [], nextCursor: null, hasMore: false });
      inbox.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("surfaces and resumes a recoverable deletion operation for the same actor", async () => {
    const ledger = t3Ledger();
    const epoch = startBoundSession(ledger, "session-1", "openai", "desktop", {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "opencode-1",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    });
    const preview = ledger.createDeletionPreview("desktop-client", {
      scope: { kind: "session", sessionId: "session-1" },
    });
    const prepared = ledger.prepareDeletion(
      {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: epoch,
        eventId: "delete-event",
        commandId: "delete-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "HistoryDeleteSession",
        payload: {
          targetSessionId: "session-1",
          confirmationToken: preview.confirmationToken,
        },
      },
      "desktop-client",
    );
    ledger.recordDeletionTargetResult(prepared.operation.deletionOperationId, "opencode-1", {
      state: "indeterminate",
      error: "transport lost",
    });
    const service = createControlService({
      ledger,
      authenticate: (request) => request.headers.get("authorization") === "Bearer test",
      retryDeletion: async (deletionOperationId, actorId) => {
        const operation = ledger.deletionOperationForRetry(deletionOperationId, actorId);
        ledger.recordDeletionTargetResult(deletionOperationId, "opencode-1", {
          state: "verified-absent",
        });
        return ledger.finalizeDeletion(operation.deletionOperationId);
      },
    });
    const base = `http://127.0.0.1:${service.port}/v1`;
    try {
      const catalog = await fetch(`${base}/sessions`, {
        headers: { Authorization: "Bearer test" },
      });
      expect(await catalog.json()).toMatchObject({
        sessions: [{ deletion: { state: "indeterminate" } }],
      });
      const denied = await fetch(
        `${base}/history/deletion-operations/${prepared.operation.deletionOperationId}/retry`,
        {
          method: "POST",
          headers: { Authorization: "Bearer test", "x-client-id": "other-client" },
        },
      );
      expect(denied.status).toBe(400);
      const retried = await fetch(
        `${base}/history/deletion-operations/${prepared.operation.deletionOperationId}/retry`,
        {
          method: "POST",
          headers: { Authorization: "Bearer test", "x-client-id": "desktop-client" },
        },
      );
      expect(await retried.json()).toMatchObject({ state: "finalized" });
      expect(
        await (
          await fetch(`${base}/sessions`, { headers: { Authorization: "Bearer test" } })
        ).json(),
      ).toEqual({ sessions: [], nextCursor: null, hasMore: false });
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("keeps Android indeterminate deletion visible and retries only for its device", async () => {
    const ledger = t3Ledger();
    const epoch = startBoundSession(
      ledger,
      "android-a",
      "openai",
      "android",
      sessionBinding("android-a"),
      DEFAULT_VOICE_SETTINGS,
      "device-a",
    );
    const preview = ledger.createDeletionPreview(
      "android:device-a",
      { scope: { kind: "session", sessionId: "android-a" } },
      "device-a",
    );
    const prepared = ledger.prepareDeletion(
      {
        protocolVersion: 1,
        sessionId: "android-a",
        provider: "openai",
        connectionEpoch: epoch,
        eventId: "android-delete-event",
        commandId: "android-delete-command",
        source: "android",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "HistoryDeleteSession",
        payload: {
          targetSessionId: "android-a",
          confirmationToken: preview.confirmationToken,
        },
      },
      "android:device-a",
      "device-a",
    );
    ledger.recordDeletionTargetResult(
      prepared.operation.deletionOperationId,
      "opencode-android-a",
      {
        state: "indeterminate",
        error: "verification timed out",
      },
    );
    const service = createControlService({
      ledger,
      authenticate: (request) => {
        const token = request.headers.get("authorization");
        if (token === "Bearer device-a") return { kind: "device", deviceId: "device-a" };
        if (token === "Bearer device-b") return { kind: "device", deviceId: "device-b" };
        return false;
      },
      retryDeletion: async (deletionOperationId, actorId, androidDeviceId) => {
        const operation = ledger.deletionOperationForRetry(
          deletionOperationId,
          actorId,
          androidDeviceId,
        );
        ledger.recordDeletionTargetResult(deletionOperationId, "opencode-android-a", {
          state: "verified-absent",
        });
        return ledger.finalizeDeletion(operation.deletionOperationId);
      },
    });
    const retryUrl = `http://127.0.0.1:${service.port}/v1/history/deletion-operations/${prepared.operation.deletionOperationId}/retry`;
    try {
      const visible = await fetch(`http://127.0.0.1:${service.port}/v1/sessions`, {
        headers: { authorization: "Bearer device-a" },
      });
      expect(await visible.json()).toMatchObject({
        sessions: [{ deletion: { state: "indeterminate" } }],
      });
      const wrongDevice = await fetch(retryUrl, {
        method: "POST",
        headers: { authorization: "Bearer device-b" },
      });
      expect(wrongDevice.status).toBe(400);
      const retried = await fetch(retryUrl, {
        method: "POST",
        headers: {
          authorization: "Bearer device-a",
          "x-client-id": "attacker-controlled-value",
        },
      });
      expect(await retried.json()).toMatchObject({ state: "finalized" });
      expect(
        await (
          await fetch(`http://127.0.0.1:${service.port}/v1/sessions`, {
            headers: { authorization: "Bearer device-a" },
          })
        ).json(),
      ).toEqual({ sessions: [], nextCursor: null, hasMore: false });
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("delivers only to the authenticated owning client and records local receipts", async () => {
    const ledger = t3Ledger();
    startBoundSession(
      ledger,
      "delivery-session",
      "openai",
      "desktop",
      sessionBinding("delivery-session"),
    );
    const service = createControlService({ ledger, authenticate: () => true });
    const open = async () => {
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
        "x-client-id": "desktop-delivery-client",
      });
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "delivery-session",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.next("session");
      for (;;) {
        const ready = await inbox.next("event");
        if (ready.event?.type === "SessionReady" && ready.replay !== true) break;
      }
      return { inbox, epoch: session.connectionEpoch as number };
    };
    try {
      const first = await open();
      const fence = {
        voiceSessionId: "delivery-session",
        recipientId: "desktop-delivery-client",
        owner: "desktop" as const,
        connectionEpoch: first.epoch,
        expectedThreadGeneration: 1,
        expectedContextEpoch: 1,
      };
      service.enqueueOwningClientDelivery({
        deliveryId: "delivery-service-1",
        voiceSessionId: fence.voiceSessionId,
        connectionEpoch: fence.connectionEpoch,
        expectedThreadGeneration: fence.expectedThreadGeneration,
        expectedContextEpoch: fence.expectedContextEpoch,
        payload: {
          kind: "late_outcome",
          outcome: { policyVersion: 1, information: "A bounded result." },
        },
      });
      expect(await first.inbox.next("client.delivery")).toMatchObject({
        delivery: { recipientId: fence.recipientId, cursor: 1 },
      });
      first.inbox.socket.send(
        JSON.stringify({
          type: "client.delivery.read",
          request: { ...fence, afterCursor: 0 },
        }),
      );
      expect(await first.inbox.next("client.delivery.batch")).toMatchObject({
        batch: { throughCursor: 1, deliveries: [{ deliveryId: "delivery-service-1" }] },
      });
      first.inbox.socket.send(
        JSON.stringify({
          type: "client.delivery.ack",
          ack: { ...fence, throughCursor: 1, receipt: "local_client" },
        }),
      );
      expect(await first.inbox.next("client.delivery.receipt")).toMatchObject({
        receipt: { throughCursor: 1, receipt: "local_client" },
      });
      first.inbox.socket.send(
        JSON.stringify({
          type: "client.delivery.read",
          request: { ...fence, recipientId: "another-client", afterCursor: 0 },
        }),
      );
      expect(await first.inbox.next("error")).toMatchObject({
        error: { message: expect.stringContaining("authenticated socket") },
      });
      first.inbox.socket.close();

      const resumed = await open();
      resumed.inbox.socket.send(
        JSON.stringify({
          type: "client.delivery.ack",
          ack: { ...fence, throughCursor: 1, receipt: "local_client" },
        }),
      );
      expect(await resumed.inbox.next("error")).toMatchObject({
        error: { message: expect.stringContaining("authenticated socket") },
      });
      service.enqueueOwningClientDelivery({
        deliveryId: "delivery-service-2",
        voiceSessionId: fence.voiceSessionId,
        connectionEpoch: resumed.epoch,
        expectedThreadGeneration: 1,
        expectedContextEpoch: 1,
        payload: {
          kind: "late_outcome",
          outcome: { policyVersion: 1, information: "A new connection result." },
        },
      });
      expect(await resumed.inbox.next("client.delivery")).toMatchObject({
        delivery: { connectionEpoch: resumed.epoch, cursor: 1 },
      });
      resumed.inbox.socket.close();
    } finally {
      await service.close();
    }
  });

  test("atomically retrieves and reconnects one late result for the same desktop owner", async () => {
    const ledger = t3Ledger();
    const initialEpoch = startBoundSession(
      ledger,
      "session-1",
      "openai",
      "desktop",
      sessionBinding("session-1"),
    );
    ledger.commitCommand(
      command(initialEpoch),
      () => [
        {
          eventId: "late-accepted",
          source: "operator",
          ingestionPolicy: "eligible",
          taskId: "task-1",
          type: "TaskAccepted",
          payload: { title: "Late work" },
        },
      ],
      undefined,
      {
        delegationId: "late-delegation",
        sessionId: "session-1",
        taskId: "task-1",
        commandId: "cmd-1",
        providerSessionId: "expired-call",
        providerCallId: "expired-tool",
      },
    );
    ledger.transitionTaskDispatch("cmd-1", "pending", "active");
    const terminal = ledger.appendTaskEvent(
      "cmd-1",
      {
        eventId: "late-terminal",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskCompleted",
        payload: { summary: "Recovered through the owning client." },
      },
      "completed",
    );
    ledger.createLateOutcomeCandidate({
      candidateId: "late-candidate",
      voiceSessionId: "session-1",
      delegationId: "late-delegation",
      taskId: "task-1",
      terminalEventSequence: terminal.sequence,
      expectedThreadGeneration: 1,
      expectedContextEpoch: 1,
      outcomeKind: "research",
      originCallExpired: true,
    });
    const service = createControlService({ ledger, authenticate: () => true });
    const open = async () => {
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
        "x-client-id": "late-desktop",
      });
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.next("session");
      return { inbox, epoch: session.connectionEpoch as number };
    };
    try {
      const first = await open();
      const requestId = "28fa085c-c7f3-4c75-8528-f6f382e0f223";
      first.inbox.socket.send(
        JSON.stringify({
          type: "client.late_outcome.retrieve",
          request: {
            voiceSessionId: "session-1",
            recipientId: "late-desktop",
            owner: "desktop",
            connectionEpoch: first.epoch,
            expectedThreadGeneration: 1,
            expectedContextEpoch: 1,
            requestId,
          },
        }),
      );
      let claimed = await first.inbox.next("client.delivery");
      while (claimed.delivery?.payload?.kind !== "late_outcome")
        claimed = await first.inbox.next("client.delivery");
      expect(claimed).toMatchObject({
        delivery: {
          deliveryId: `late-outcome-recovery:${requestId}`,
          payload: {
            kind: "late_outcome",
            outcome: { information: "Recovered through the owning client." },
          },
        },
      });
      first.inbox.socket.close();

      const resumed = await open();
      const rebound = await resumed.inbox.next("client.delivery");
      expect(rebound).toMatchObject({
        delivery: {
          deliveryId: `late-outcome-recovery:${requestId}`,
          connectionEpoch: resumed.epoch,
          cursor: 1,
        },
      });
      resumed.inbox.socket.send(
        JSON.stringify({
          type: "client.delivery.ack",
          ack: {
            voiceSessionId: "session-1",
            recipientId: "late-desktop",
            owner: "desktop",
            connectionEpoch: resumed.epoch,
            expectedThreadGeneration: 1,
            expectedContextEpoch: 1,
            throughCursor: 1,
            receipt: "local_client",
          },
        }),
      );
      expect(await resumed.inbox.next("client.delivery.receipt")).toBeTruthy();
      resumed.inbox.socket.close();

      const settled = await open();
      expect(
        ledger.database
          .query<{ count: number }, []>(`
            SELECT COUNT(*) AS count FROM client_deliveries
            WHERE session_id = 'session-1' AND kind = 'late_outcome'
              AND acknowledged_at IS NULL
          `)
          .get()?.count,
      ).toBe(0);
      settled.inbox.socket.close();
    } finally {
      await service.close();
    }
  });

  test("does not publish current raw events to a replaced connection epoch", async () => {
    const ledger = t3Ledger();
    startBoundSession(
      ledger,
      "epoch-fenced-events",
      "openai",
      "desktop",
      sessionBinding("epoch-fenced-events"),
    );
    const service = createControlService({ ledger, authenticate: () => true });
    const resume = async () => {
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
        "x-client-id": "epoch-fenced-desktop",
      });
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "epoch-fenced-events",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.next("session");
      for (;;) {
        const ready = await inbox.next("event");
        if (ready.event?.type === "SessionReady" && ready.replay !== true) break;
      }
      return { inbox, epoch: session.connectionEpoch as number };
    };
    try {
      const replaced = await resume();
      const current = await resume();
      expect(await replaced.inbox.hasQueued("event")).toBeFalse();
      service.appendEvent("epoch-fenced-events", current.epoch, {
        eventId: "current-secret-progress",
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskProgress",
        taskId: "unprojected-task",
        payload: { message: "SECRET_CURRENT_PROGRESS" },
      });
      expect(await current.inbox.next("event")).toMatchObject({
        event: { payload: { message: "SECRET_CURRENT_PROGRESS" } },
      });
      expect(await replaced.inbox.hasQueued("event")).toBeFalse();
      replaced.inbox.socket.close();
      current.inbox.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("delivers bounded work status to desktop and Android owners", async () => {
    const scenarios = [
      {
        owner: "desktop" as const,
        sessionId: "desktop-status",
        clientId: "desktop-status-client",
      },
      {
        owner: "android" as const,
        sessionId: "android-status",
        clientId: "android:status-device",
        deviceId: "status-device",
        credential: "status-device-credential-that-is-long-enough-for-tests",
      },
    ];
    for (const scenario of scenarios) {
      const ledger = t3Ledger();
      if (scenario.deviceId && scenario.credential)
        enrollTestDevice(ledger, scenario.deviceId, scenario.credential, "Status device");
      startBoundSession(
        ledger,
        scenario.sessionId,
        "openai",
        scenario.owner,
        sessionBinding(scenario.sessionId),
        undefined,
        scenario.deviceId,
      );
      const errors: unknown[] = [];
      const service = createControlService({
        ledger,
        authenticate: (request) =>
          scenario.credential &&
          request.headers.get("authorization") === `Bearer ${scenario.credential}`
            ? { kind: "device" as const, deviceId: scenario.deviceId! }
            : { kind: "admin" as const },
        prepareSession: async () => ({
          commit() {},
          rollback() {},
        }),
        onError: (error) => errors.push(error),
      });
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
        "x-client-id": scenario.clientId,
        ...(scenario.credential ? { authorization: `Bearer ${scenario.credential}` } : {}),
      });
      try {
        inbox.socket.send(
          JSON.stringify({
            type: "resume",
            sessionId: scenario.sessionId,
            provider: "openai",
            owner: scenario.owner,
            afterSequence: 0,
          }),
        );
        const session = await inbox.next();
        expect(session).toMatchObject({ type: "session" });
        const persona = ledger.personaSnapshot(scenario.sessionId);
        expect(session).toMatchObject({
          recipientId: scenario.clientId,
          owner: scenario.owner,
          threadGeneration: 1,
          contextEpoch: 1,
          persona: { id: "sky", revision: persona.revision, displayName: "Kate" },
        });
        expect(session.livePersona).toEqual({
          provider: "openai",
          voice: "voice_6b268b111f54819186c1060a73ff5165",
        });
        expect(JSON.stringify(session)).not.toContain(persona.effective.operator);
        await inbox.next("event");
        const epoch = session.connectionEpoch as number;
        const commandId = `${scenario.owner}-status-command`;
        const taskId = `${scenario.owner}-status-task`;
        const delegationId = `${scenario.owner}-status-delegation`;
        ledger.commitCommand(
          {
            ...command(epoch, commandId),
            sessionId: scenario.sessionId,
            provider: "openai",
            source: scenario.owner,
            taskId,
          },
          () => [
            {
              eventId: `${scenario.owner}-accepted`,
              source: "operator",
              ingestionPolicy: "eligible",
              type: "TaskAccepted",
              taskId,
              payload: { title: "SECRET_ACCEPTED_TITLE" },
            },
          ],
          service.publish,
          {
            delegationId,
            sessionId: scenario.sessionId,
            taskId,
            commandId,
            providerSessionId: `openai-session`,
            providerCallId: `openai-call`,
          },
        );
        let latest = await inbox.next("client.delivery");
        expect(latest.delivery.payload.batch.updates.at(-1).kind).toBe("accepted");

        for (let index = 0; index < 10; index += 1) {
          ledger.appendTaskEvent(
            commandId,
            {
              eventId: `${scenario.owner}-progress-${index}`,
              source: "operator",
              ingestionPolicy: "eligible",
              type: "TaskProgress",
              payload: { message: `SECRET_PROGRESS_${index}` },
            },
            undefined,
            service.publish,
          );
          latest = await inbox.next("client.delivery");
        }
        expect(
          latest.delivery.payload.batch.updates.filter(
            (update: { kind: string }) => update.kind === "progress",
          ),
        ).toHaveLength(8);

        ledger.appendTaskEvent(
          commandId,
          {
            eventId: `${scenario.owner}-question`,
            source: "operator",
            ingestionPolicy: "eligible",
            type: "TaskQuestion",
            payload: {
              questionId: "SECRET_QUESTION_ID",
              prompt: "SECRET_QUESTION_PROMPT",
              questions: [
                {
                  header: "Secret",
                  question: "SECRET_QUESTION",
                  options: [{ label: "Secret", description: "SECRET_OPTION" }],
                },
              ],
            },
          },
          undefined,
          service.publish,
        );
        latest = await inbox.next("client.delivery");
        expect(latest.delivery.payload.batch.updates.at(-1).kind).toBe("waiting_for_question");
        const deliveryCountBeforeApproval = ledger.database
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM client_deliveries WHERE session_id = ?",
          )
          .get(scenario.sessionId)!.count;
        ledger.appendTaskEvent(
          commandId,
          {
            eventId: `${scenario.owner}-approval`,
            source: "operator",
            ingestionPolicy: "eligible",
            type: "TaskApprovalRequired",
            payload: { approvalId: "SECRET_APPROVAL_ID", prompt: "SECRET_APPROVAL_PROMPT" },
          },
          undefined,
          service.publish,
        );
        expect(
          ledger.database
            .query<{ count: number }, [string]>(
              "SELECT COUNT(*) AS count FROM client_deliveries WHERE session_id = ?",
            )
            .get(scenario.sessionId)!.count,
        ).toBe(deliveryCountBeforeApproval);

        ledger.appendTaskEvent(
          commandId,
          {
            eventId: `${scenario.owner}-terminal`,
            source: "operator",
            ingestionPolicy: "eligible",
            type: "TaskCompleted",
            payload: { summary: "SECRET_TERMINAL_SUMMARY" },
          },
          "completed",
          service.publish,
        );
        latest = await inbox.next("client.delivery");
        expect(latest.delivery.payload.batch.updates.at(-1)).toMatchObject({
          kind: "completed",
          terminal: true,
        });
        expect(JSON.stringify(latest.delivery)).not.toContain("SECRET_");
        const throughCursor = latest.delivery.cursor as number;
        inbox.socket.send(
          JSON.stringify({
            type: "client.delivery.ack",
            ack: {
              voiceSessionId: scenario.sessionId,
              recipientId: scenario.clientId,
              owner: scenario.owner,
              connectionEpoch: epoch,
              expectedThreadGeneration: 1,
              expectedContextEpoch: 1,
              throughCursor,
              receipt: "local_client",
            },
          }),
        );
        expect(await inbox.next("client.delivery.receipt")).toMatchObject({
          receipt: { throughCursor, receipt: "local_client" },
        });
        expect(errors).toEqual([]);

        inbox.socket.close();
        const resumed = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
          "x-client-id": scenario.clientId,
          ...(scenario.credential ? { authorization: `Bearer ${scenario.credential}` } : {}),
        });
        resumed.socket.send(
          JSON.stringify({
            type: "resume",
            sessionId: scenario.sessionId,
            provider: "openai",
            owner: scenario.owner,
            afterSequence: latest.delivery.payload.batch.throughSourceSequence,
          }),
        );
        const resumedSession = await resumed.next("session");
        await resumed.next("event");
        const restored = await resumed.next("client.delivery");
        expect(restored.delivery).toMatchObject({
          connectionEpoch: resumedSession.connectionEpoch,
          cursor: 1,
          payload: { kind: "voice_update_batch" },
        });
        expect(restored.delivery.payload.batch.updates.at(-1).kind).toBe("completed");
        resumed.socket.close();

        const resetEpoch = resumedSession.connectionEpoch as number;
        expect(
          ledger.claimDelegationCallback(
            delegationId,
            scenario.sessionId,
            `openai-session`,
            `openai-call`,
          ),
        ).not.toBeNull();
        ledger.completeDelegationCallback(
          delegationId,
          scenario.sessionId,
          `openai-session`,
          `openai-call`,
        );
        resetBoundSession(
          ledger,
          {
            protocolVersion: 1,
            sessionId: scenario.sessionId,
            provider: "openai",
            connectionEpoch: resetEpoch,
            eventId: `${scenario.owner}-reset-event`,
            commandId: `${scenario.owner}-reset-command`,
            source: scenario.owner,
            ingestionPolicy: "eligible",
            createdAt: new Date().toISOString(),
            type: "SessionReset",
            payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
          },
          {
            ...sessionBinding(scenario.sessionId),
            threadGeneration: 2,
            contextEpoch: 2,
            opencodeSessionId: `opencode-${scenario.sessionId}-reset`,
          },
        );
        const resetConnection = ledger.resumeSessionConnection(
          scenario.sessionId,
          "openai",
          scenario.owner,
          scenario.deviceId,
        );
        expect(ledger.latestVoiceUpdateProjection(scenario.sessionId, resetConnection)).toBeNull();
      } finally {
        inbox.socket.close();
        await service.close();
        ledger.close();
      }
    }
  });

  test("resume replays old events before the new ready event", async () => {
    const service = createControlService({
      decide: (input) => [
        {
          eventId: `accepted-${input.commandId}`,
          source: "operator",
          ingestionPolicy: "eligible",
          type: "TaskAccepted",
          taskId: input.taskId ?? input.commandId,
          payload: {},
        },
      ],
    });
    try {
      const first = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await first.next("session");
      await first.next("event");
      first.socket.send(JSON.stringify(command(session.connectionEpoch)));
      await first.next("event");
      await first.next("command");
      first.socket.close();

      const resumed = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 1,
        }),
      );
      await resumed.next("session");
      const replay = await resumed.next("event");
      const ready = await resumed.next("event");
      expect(replay.replay).toBeTrue();
      expect(replay.event.sequence).toBe(2);
      expect(ready.replay).toBeUndefined();
      expect(ready.event.type).toBe("SessionReady");
      expect(ready.event.sequence).toBe(3);
      resumed.socket.close();
    } finally {
      await service.close();
    }
  });

  test("an invalid Android replay cursor leaves the current connection and call intact", async () => {
    const ledger = t3Ledger();
    const deviceId = "phone";
    const sessionId = "android-session";
    const epoch = startBoundSession(
      ledger,
      sessionId,
      "openai",
      "android",
      sessionBinding(sessionId),
      DEFAULT_VOICE_SETTINGS,
      deviceId,
    );
    const announced: Array<string | null | undefined> = [];
    let commits = 0;
    const service = createControlService({
      ledger,
      authenticate: () => ({ kind: "device", deviceId }),
      prepareSession: async () => ({
        commit() {
          commits++;
        },
        rollback() {},
      }),
      onSession: (session) => {
        announced.push(session.voiceCallId);
      },
    });
    const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
    const voiceCallId = crypto.randomUUID();
    const resume = (afterSequence: number) =>
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          provider: "openai",
          owner: "android",
          sessionId,
          voiceCallId,
          afterSequence,
        }),
      );
    try {
      resume(99);
      expect(await inbox.next()).toMatchObject({
        type: "error",
        error: { message: "Replay cursor 99 is beyond 0" },
      });
      expect(commits).toBe(0);
      expect(announced).toEqual([]);
      ledger.assertCurrentConnection(sessionId, "openai", epoch);
      resume(0);
      expect(await inbox.next()).toMatchObject({ type: "session", connectionEpoch: epoch + 1 });
      expect(announced).toEqual([voiceCallId]);
    } finally {
      inbox.socket.close();
      await service.close();
      ledger.close();
    }
  });

  test.each([
    ["phone", "android", { kind: "device", deviceId: "prompt-device" }],
    ["desktop app", "desktop", { kind: "admin" }],
  ] as const)(
    "a resume of a %s supplies only the still-actionable prompt even after its replay cursor",
    async (_, owner, principal) => {
      const ledger = t3Ledger();
      const id = "session-1";
      let epoch = startBoundSession(
        ledger,
        id,
        "openai",
        owner,
        sessionBinding(id),
        DEFAULT_VOICE_SETTINGS,
        principal.kind === "device" ? principal.deviceId : undefined,
      );
      const prompt = ledger.appendEvent(id, epoch, {
        eventId: "approval",
        taskId: "task-1",
        type: "TaskApprovalRequired",
        source: "operator",
        ingestionPolicy: "eligible",
        payload: { approvalId: "request", prompt: "Continue?" },
      });
      const service = createControlService({
        ledger,
        authenticate: () => principal,
        prepareSession: async () => ({ commit() {}, rollback() {} }),
      });
      async function resume(afterSequence: number) {
        const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
        try {
          inbox.socket.send(
            JSON.stringify({
              type: "resume",
              sessionId: id,
              provider: "openai",
              owner,
              afterSequence,
            }),
          );
          epoch = (await inbox.next("session")).connectionEpoch;
          for (;;) {
            const frame = await inbox.next("event");
            if (!frame.replay) return frame;
          }
        } finally {
          inbox.socket.close();
        }
      }
      try {
        expect((await resume(prompt.sequence)).pendingPrompt).toEqual(prompt);
        ledger.commitCommand(
          {
            ...command(epoch),
            source: owner,
            type: "ApprovalRespond",
            payload: { approvalId: "request", decision: "approve" },
          },
          () => [],
        );
        expect(await resume(0)).toMatchObject({
          event: { type: "SessionReady" },
          pendingPrompt: null,
        });
      } finally {
        await service.close();
        ledger.close();
      }
    },
  );

  test("enrolls one Android principal and closes its live socket on revocation", async () => {
    const ledger = new Ledger(":memory:");
    const issued = ledger.createAndroidEnrollmentTicket({
      origin: "https://overseer.example.ts/",
      displayName: "Bex phone",
    });
    const qr = JSON.parse(issued.payload) as { ticket: string; displayName: string };
    const credential = "ccccccccccccccccccccccccccccccccccccccccccc";
    const deviceId = "5194aab1-84a4-4b2e-88e4-ff525df139dd";
    const selfIssued = ledger.createAndroidEnrollmentTicket({
      origin: "https://overseer.example.ts/",
      displayName: "Self revoke phone",
    });
    const selfQr = JSON.parse(selfIssued.payload) as { ticket: string; displayName: string };
    const selfCredential = "ddddddddddddddddddddddddddddddddddddddddddd";
    const selfDeviceId = "6d847367-f243-4bdb-93ed-2c8d9158338a";
    const service = createControlService({
      ledger,
      authenticate: (request) => {
        const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (supplied === "admin") return { kind: "admin" };
        const device = supplied ? ledger.authenticateAndroidDevice(supplied) : undefined;
        return device ? { kind: "device", deviceId: device.deviceId } : false;
      },
      exchangeAndroidEnrollment: (request) => ledger.enrollAndroidDevice(request),
      createAndroidEnrollmentTicket: (request) => ledger.createAndroidEnrollmentTicket(request),
      createAndroidEnrollmentQr: () => ({ qr: JSON.parse(issued.payload) }),
      listAndroidDevices: () => ledger.androidDevices(),
      revokeAndroidDevice: (id) => ledger.revokeAndroidDevice(id),
    });
    try {
      const base = `http://127.0.0.1:${service.port}`;
      expect((await fetch(`${base}/v1/android/enrollment-qr`, { method: "POST" })).status).toBe(
        401,
      );
      const enrollmentQr = await fetch(`${base}/v1/android/enrollment-qr`, {
        method: "POST",
        headers: { authorization: "Bearer admin" },
      });
      expect(enrollmentQr.status).toBe(201);
      expect((await enrollmentQr.json()).qr.displayName).toBe("Bex phone");
      const enrolled = await fetch(`${base}/v1/android/enroll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ticket: qr.ticket,
          deviceId,
          displayName: qr.displayName,
          credential,
        }),
      });
      expect(enrolled.status).toBe(201);
      expect((await enrolled.json()).deviceId).toBe(deviceId);
      expect(
        (
          await fetch(`${base}/v1/android/enroll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ticket: selfQr.ticket,
              deviceId: selfDeviceId,
              displayName: selfQr.displayName,
              credential: selfCredential,
            }),
          })
        ).status,
      ).toBe(201);
      const devices = await fetch(`${base}/v1/android/devices`, {
        headers: { authorization: "Bearer admin" },
      });
      expect(devices.status).toBe(200);
      const activeDevices = (await devices.json()).devices;
      expect(activeDevices).toHaveLength(2);
      expect(activeDevices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ deviceId, displayName: "Bex phone", status: "active" }),
          expect.objectContaining({
            deviceId: selfDeviceId,
            displayName: "Self revoke phone",
            status: "active",
          }),
        ]),
      );
      expect(
        (
          await fetch(`${base}/v1/android/devices/self`, {
            headers: { authorization: `Bearer ${credential}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${base}/v1/android/devices/${deviceId}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${credential}` },
          })
        ).status,
      ).toBe(403);

      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
        Authorization: `Bearer ${credential}`,
      });
      const closed = new Promise<number>((resolve) =>
        inbox.socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
      );
      const revoked = await fetch(`${base}/v1/android/devices/${deviceId}`, {
        method: "DELETE",
        headers: { authorization: "Bearer admin" },
      });
      expect(revoked.status).toBe(200);
      expect(await closed).toBe(4003);
      expect(
        (
          await fetch(`${base}/v1/sessions`, {
            headers: { authorization: `Bearer ${credential}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${base}/v1/android/devices/self`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${selfCredential}` },
          })
        ).status,
      ).toBe(200);
      expect(ledger.authenticateAndroidDevice(selfCredential)).toBeUndefined();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("fences Android lifecycle mutations to the owning device", async () => {
    const ledger = t3Ledger();
    startBoundSession(
      ledger,
      "android-a",
      "openai",
      "android",
      sessionBinding("android-a"),
      DEFAULT_VOICE_SETTINGS,
      "device-a",
    );
    startBoundSession(
      ledger,
      "android-b",
      "openai",
      "android",
      sessionBinding("android-b"),
      DEFAULT_VOICE_SETTINGS,
      "device-b",
    );
    startBoundSession(ledger, "desktop-only", "openai", "desktop", sessionBinding("desktop-only"));
    const service = createControlService({
      ledger,
      authenticate: (request) => {
        const token = request.headers.get("authorization");
        if (token === "Bearer device-a") return { kind: "device", deviceId: "device-a" };
        if (token === "Bearer device-b") return { kind: "device", deviceId: "device-b" };
        if (token === "Bearer admin") return { kind: "admin" };
        return false;
      },
      prepareSession: async () => ({ commit() {}, async rollback() {} }),
      executeDeletion: async (input, actorId, androidDeviceId) => {
        const prepared = ledger.prepareDeletion(input, actorId, androidDeviceId);
        for (const target of prepared.operation.targets)
          ledger.recordDeletionTargetResult(
            prepared.operation.deletionOperationId,
            target.opencodeSessionId,
            { state: "verified-absent" },
          );
        return ledger.finalizeDeletion(prepared.operation.deletionOperationId);
      },
      createOpenAiCall: async () => ({ answerSdp: "v=0\r\nanswer" }),
      endOpenAiCall: () => ({ closed: true }),
    });
    try {
      const base = `http://127.0.0.1:${service.port}`;
      const headers = {
        authorization: "Bearer device-a",
        "content-type": "application/json",
      };
      const catalog = (await (await fetch(`${base}/v1/sessions`, { headers })).json()) as {
        sessions: Array<{ sessionId: string }>;
      };
      expect(catalog.sessions.map((item) => item.sessionId)).toEqual(["android-a"]);

      for (const sessionId of ["android-b", "desktop-only"]) {
        const call = await fetch(`${base}/v1/openai/calls`, {
          method: "POST",
          headers,
          body: JSON.stringify({ sessionId, connectionEpoch: 1, sdp: "v=0" }),
        });
        expect(call.status).toBe(400);
      }
      const ownedPreview = await fetch(`${base}/v1/history/deletion-previews`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scope: { kind: "session", sessionId: "android-a" } }),
      });
      expect(ownedPreview.status).toBe(200);
      expect(await ownedPreview.json()).toMatchObject({ sessionCount: 1, targetCount: 1 });
      const otherPreview = await fetch(`${base}/v1/history/deletion-previews`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scope: { kind: "session", sessionId: "android-b" } }),
      });
      expect(otherPreview.status).toBe(400);

      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`, {
        Authorization: "Bearer device-a",
      });
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "android-b",
          provider: "openai",
          owner: "android",
          afterSequence: 0,
        }),
      );
      expect(await inbox.next("error")).toMatchObject({
        error: { code: "invalid_message", message: expect.stringContaining("not authorized") },
      });
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "android-a",
          provider: "openai",
          owner: "android",
          afterSequence: 0,
        }),
      );
      const session = await inbox.next("session");
      await inbox.next("event");
      inbox.socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "android-a",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "android-reset-event",
          commandId: "android-reset-command",
          source: "android",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "SessionReset",
          payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
        }),
      );
      expect(await inbox.next("command")).toMatchObject({
        commandId: "android-reset-command",
        outcome: {
          status: "succeeded",
          reset: { threadGeneration: 2, contextEpoch: 2 },
        },
      });
      inbox.socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "android-a",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "android-stale-reset-event",
          commandId: "android-stale-reset-command",
          source: "android",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "SessionReset",
          payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
        }),
      );
      expect(await inbox.next("error")).toMatchObject({
        commandId: "android-stale-reset-command",
        error: { message: expect.stringContaining("generation") },
      });

      const allPreviewResponse = await fetch(`${base}/v1/history/deletion-previews`, {
        method: "POST",
        headers,
        body: JSON.stringify({ scope: { kind: "all" } }),
      });
      expect(allPreviewResponse.status).toBe(200);
      const allPreview = (await allPreviewResponse.json()) as {
        confirmationToken: string;
        sessionCount: number;
        targetCount: number;
      };
      // The generation Reset started has no thread until its first use.
      expect(allPreview).toMatchObject({ sessionCount: 1, targetCount: 1 });
      inbox.socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "android-a",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "android-delete-event",
          commandId: "android-delete-command",
          source: "android",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "HistoryDeleteAll",
          payload: { confirmationToken: allPreview.confirmationToken },
        }),
      );
      expect(await inbox.next("command")).toMatchObject({
        commandId: "android-delete-command",
        outcome: {
          status: "succeeded",
          deletion: { state: "finalized", sessionCount: 1, targetCount: 1 },
        },
      });
      expect(await (await fetch(`${base}/v1/sessions`, { headers })).json()).toEqual({
        sessions: [],
        nextCursor: null,
        hasMore: false,
      });
      const otherCatalog = await fetch(`${base}/v1/sessions`, {
        headers: { authorization: "Bearer device-b" },
      });
      expect(await otherCatalog.json()).toMatchObject({
        sessions: [{ sessionId: "android-b", threadGeneration: 1 }],
      });
      inbox.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("keeps the durable Reset result authoritative if cache publication fails", async () => {
    const ledger = t3Ledger();
    const resetJobs: string[] = [];
    startBoundSession(ledger, "session-1", "openai", "desktop", {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "opencode-1",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    });
    const errors: unknown[] = [];
    const service = createControlService({
      ledger,
      codingWorkers: {
        bind: () => undefined,
        async afterReset(sessionId) {
          resetJobs.push(sessionId);
        },
        async afterStop() {},
      },
      onError: (error) => {
        errors.push(error);
        throw new Error("diagnostic reporter failed");
      },
      afterReset: () => {
        throw new Error("cache publication failed");
      },
    });
    try {
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.next("session");
      await inbox.next("event");
      const reset = resetCommand(session.connectionEpoch);
      inbox.socket.send(JSON.stringify(reset));
      expect(await inbox.next("command")).toMatchObject({
        commandId: "reset-1",
        duplicate: false,
        outcome: { status: "succeeded", reset: { threadGeneration: 2, contextEpoch: 2 } },
      });
      expect(errors).toEqual([new Error("cache publication failed")]);
      expect(resetJobs).toEqual(["session-1"]);
      expect(ledger.operatorGeneration("session-1")?.threadGeneration).toBe(2);
      inbox.socket.send(JSON.stringify(reset));
      expect(await inbox.next("command")).toMatchObject({
        commandId: "reset-1",
        duplicate: true,
        outcome: { status: "succeeded", reset: { threadGeneration: 2, contextEpoch: 2 } },
      });
      expect(errors).toHaveLength(1);
      expect(resetJobs).toEqual(["session-1"]);
      inbox.socket.close();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("serves bounded keyset pages, strict cursor errors, status, and scoped exact lookup", async () => {
    const ledger = t3Ledger();
    for (const sessionId of ["tie-a", "tie-b", "tie-c"])
      startBoundSession(ledger, sessionId, "openai", "desktop", sessionBinding(sessionId));
    startBoundSession(
      ledger,
      "owned-a",
      "openai",
      "android",
      sessionBinding("owned-a"),
      DEFAULT_VOICE_SETTINGS,
      "device-a",
    );
    startBoundSession(
      ledger,
      "owned-b",
      "openai",
      "android",
      sessionBinding("owned-b"),
      DEFAULT_VOICE_SETTINGS,
      "device-b",
    );
    ledger.database
      .query("UPDATE sessions SET updated_at = ? WHERE session_id IN ('tie-a','tie-b','tie-c')")
      .run("2026-08-12T00:00:00.000Z");
    const service = createControlService({
      ledger,
      authenticate: (request) => {
        const token = request.headers.get("authorization");
        if (token === "Bearer device-a") return { kind: "device", deviceId: "device-a" };
        if (token === "Bearer device-b") return { kind: "device", deviceId: "device-b" };
        if (token === "Bearer admin") return { kind: "admin" };
        return false;
      },
    });
    try {
      const base = `http://127.0.0.1:${service.port}`;
      const first = await fetch(`${base}/v1/sessions?limit=1`, {
        headers: { authorization: "Bearer admin" },
      });
      expect(first.status).toBe(200);
      const firstPage = (await first.json()) as {
        sessions: Array<{ sessionId: string }>;
        nextCursor: string | null;
        hasMore: boolean;
      };
      expect(firstPage.sessions.map(({ sessionId }) => sessionId)).toEqual(["tie-c"]);
      expect(firstPage.hasMore).toBeTrue();
      const middle = await fetch(`${base}/v1/sessions?limit=1&cursor=${firstPage.nextCursor}`, {
        headers: { authorization: "Bearer admin" },
      });
      expect(
        (await middle.json()).sessions.map(({ sessionId }: { sessionId: string }) => sessionId),
      ).toEqual(["tie-b"]);
      expect(
        (
          await fetch(`${base}/v1/sessions?limit=101`, {
            headers: { authorization: "Bearer admin" },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${base}/v1/sessions?limit=01`, {
            headers: { authorization: "Bearer admin" },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${base}/v1/sessions?cursor=not-a-cursor`, {
            headers: { authorization: "Bearer admin" },
          })
        ).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/v1/sessions/tie-a`, { headers: { authorization: "Bearer admin" } }))
          .status,
      ).toBe(200);
      expect(
        (await fetch(`${base}/v1/sessions/owned-a`, { headers: { authorization: "Bearer admin" } }))
          .status,
      ).toBe(404);
      expect(
        (
          await fetch(`${base}/v1/sessions/owned-a`, {
            headers: { authorization: "Bearer device-a" },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${base}/v1/sessions/owned-a`, {
            headers: { authorization: "Bearer device-b" },
          })
        ).status,
      ).toBe(404);
      await expect(
        (
          await fetch(`${base}/v1/sessions/status`, { headers: { authorization: "Bearer admin" } })
        ).json(),
      ).resolves.toMatchObject({
        hasSessions: true,
        hasOutstandingWork: false,
        hasNonFinalizedDeletions: false,
        deleteAllEligible: true,
        deleteAllBlockers: [],
      });
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("accepts canonical cursors for long persisted session IDs", async () => {
    const ledger = t3Ledger();
    const oversizedSessionId = `session-${"x".repeat(1_500)}`;
    startBoundSession(
      ledger,
      oversizedSessionId,
      "openai",
      "desktop",
      sessionBinding(oversizedSessionId),
    );
    startBoundSession(ledger, "next-session", "openai", "desktop", sessionBinding("next-session"));
    ledger.database
      .query("UPDATE sessions SET updated_at = ? WHERE session_id IN (?, ?)")
      .run("2026-08-12T00:00:00.000Z", oversizedSessionId, "next-session");
    const service = createControlService({
      ledger,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
    });
    try {
      const base = `http://127.0.0.1:${service.port}`;
      const first = await fetch(`${base}/v1/sessions?limit=1`, {
        headers: { authorization: "Bearer admin" },
      });
      expect(first.status).toBe(200);
      const firstPage = (await first.json()) as {
        sessions: Array<{ sessionId: string }>;
        nextCursor: string | null;
      };
      expect(firstPage.sessions.map(({ sessionId }) => sessionId)).toEqual([oversizedSessionId]);
      expect(firstPage.nextCursor?.length).toBeGreaterThan(1_024);

      const second = await fetch(
        `${base}/v1/sessions?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor ?? "")}`,
        { headers: { authorization: "Bearer admin" } },
      );
      expect(second.status).toBe(200);
      const secondPage = (await second.json()) as { sessions: Array<{ sessionId: string }> };
      expect(secondPage.sessions).toHaveLength(1);
      expect(secondPage.sessions[0]?.sessionId).toBe("next-session");

      const malformed = await fetch(`${base}/v1/sessions?cursor=not-a-cursor`, {
        headers: { authorization: "Bearer admin" },
      });
      expect(malformed.status).toBe(400);
      const decoded = JSON.parse(
        Buffer.from(firstPage.nextCursor ?? "", "base64url").toString("utf8"),
      ) as { v: number; updatedAt: string; sessionId: string };
      const noncanonical = Buffer.from(
        JSON.stringify({
          sessionId: decoded.sessionId,
          v: decoded.v,
          updatedAt: decoded.updatedAt,
        }),
      ).toString("base64url");
      const rejectedNoncanonical = await fetch(
        `${base}/v1/sessions?cursor=${encodeURIComponent(noncanonical)}`,
        { headers: { authorization: "Bearer admin" } },
      );
      expect(rejectedNoncanonical.status).toBe(400);
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("a desktop call receives a content-free inbox change signal", async () => {
    const ledger = new Ledger(":memory:");
    const service = createControlService({
      ledger,
      authenticate: () => ({ kind: "admin" }),
      prepareSession: async () => ({ commit() {}, rollback() {} }),
    });
    const inbox = await SocketInbox.open("ws://127.0.0.1:" + service.port + "/v1/control");
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "private",
          provider: "openai",
          owner: "desktop",
        }),
      );
      await inbox.next("session");
      ledger.phoneErrands.createDecisionCard({
        sessionId: "private",
        title: "Private",
        question: "Approve?",
        lockScreenPrompt: "Decision needed",
        urgency: "high",
        options: [{ id: "no", kind: "no", label: "No" }],
        allowFreeText: false,
      });
      expect(await inbox.next("phone_inbox.changed")).toEqual({ type: "phone_inbox.changed" });
    } finally {
      inbox.socket.close();
      await service.close();
      ledger.close();
    }
  });
  test("the iPad has the owner's whole inbox, unlike a phone without a role", async () => {
    const ledger = new Ledger(":memory:");
    const deviceId = "11111111-1111-4111-8111-111111111111";
    enrollTestDevice(ledger, deviceId, "a".repeat(43), "Device");
    const card = ledger.phoneErrands.createDecisionCard({
      sessionId: "private",
      title: "Private offer",
      question: "Approve?",
      lockScreenPrompt: "Decision needed",
      urgency: "high",
      options: [{ id: "yes", kind: "yes", label: "Yes" }],
      allowFreeText: false,
    });
    const phoneLineControl = new PhoneLineControlBridge({});
    const service = createControlService({
      ledger,
      phoneLineControl,
      authenticate: () => ({ kind: "device", deviceId }),
      prepareSession: async () => ({ commit() {}, rollback() {} }),
      answerPhoneDecision: async (reply) => ledger.phoneErrands.answerDecisionCard(reply),
    });
    const inboxes: SocketInbox[] = [];
    const chat = async (kind: "ipad" | "phone") => {
      const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
      inboxes.push(inbox);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: `inbox-${kind}`,
          provider: "openai",
          owner: "android",
          callDevice: { kind },
        }),
      );
      await inbox.next("session");
      return async (action: string, params: Record<string, unknown> = {}) => {
        inbox.socket.send(
          JSON.stringify({ type: "phone_inbox.request", requestId: "test", action, ...params }),
        );
        return inbox.next("phone_inbox.response");
      };
    };
    try {
      const phone = await chat("phone");
      expect((await phone("get")).snapshot.pendingDecisions).toEqual([]);
      const iPad = await chat("ipad");
      expect((await iPad("get")).snapshot.pendingDecisions).toEqual([card]);
      phoneLineControl.configureDevices({ fullLineDeviceId: deviceId });
      const refused = await iPad("get");
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused)).not.toContain("Private offer");
      phoneLineControl.configureDevices({ fullLineDeviceId: null });
      const answered = await iPad("reply", {
        reply: {
          cardId: card.cardId,
          revision: card.revision,
          clientRequestId: "choice",
          selectedOptionId: "yes",
          singleUseNonce: card.singleUseNonce,
        },
      });
      expect(answered.result.status).toBe("accepted");
    } finally {
      for (const inbox of inboxes) inbox.socket.close();
      await service.close();
      ledger.close();
    }
  });
  test("private inbox socket requires the active enrolled companion in a current owner chat", async () => {
    const ledger = new Ledger(":memory:");
    const deviceId = "11111111-1111-4111-8111-111111111111";
    const credential = "a".repeat(43);
    enrollTestDevice(ledger, deviceId, credential, "Companion");
    const settings = ledger.phoneLineSettings();
    ledger.setPhoneLineSettings(settings.revision, {
      ...settings,
      outboundCompanionDeviceId: deviceId,
    });
    const card = ledger.phoneErrands.createDecisionCard({
      sessionId: "private",
      title: "Private offer",
      question: "Approve?",
      lockScreenPrompt: "Decision needed",
      urgency: "high",
      options: [{ id: "yes", kind: "yes", label: "Yes" }],
      allowFreeText: false,
    });
    let external = false;
    let recording: Buffer<ArrayBuffer> | undefined = Buffer.alloc(200_000, "voice");
    const phoneLineControl = new PhoneLineControlBridge({});
    const service = createControlService({
      ledger,
      phoneLineControl,
      authenticate: (req) =>
        req.method === "PUT" ? { kind: "admin" } : { kind: "device", deviceId },
      prepareSession: async () => ({ commit() {}, rollback() {} }),
      sessionTrustTier: () => (external ? "external_phone" : "owner"),
      answerPhoneDecision: async (reply) => ledger.phoneErrands.answerDecisionCard(reply),
      readWhatsAppAudio: async () => {
        if (!recording) throw new Error("WhatsApp is offline.");
        return recording;
      },
    });
    const inbox = await SocketInbox.open(`ws://127.0.0.1:${service.port}/v1/control`);
    try {
      const sessionId = "companion-inbox";
      inbox.socket.send(
        JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "android" }),
      );
      await inbox.next("session");
      const send = async (action: string, params: Record<string, unknown> = {}) => {
        inbox.socket.send(
          JSON.stringify({ type: "phone_inbox.request", requestId: "test", action, ...params }),
        );
        return inbox.next("phone_inbox.response");
      };
      const deny = async (action: string, params: Record<string, unknown> = {}) => {
        const response = await send(action, params);
        expect(response.ok).toBe(false);
        expect(JSON.stringify(response)).not.toContain(card.singleUseNonce);
        expect(JSON.stringify(response)).not.toContain("Private offer");
      };
      phoneLineControl.configureDevices({
        fullLineDeviceId: deviceId,
        outboundCompanionDeviceId: null,
      });
      await deny("get");
      phoneLineControl.configureDevices({ fullLineDeviceId: null });
      const now = new Date().toISOString();
      ledger.phoneErrands.upsertInboxItem({
        itemId: "wa-test",
        kind: "whatsapp",
        priority: "normal",
        state: "unread",
        title: "WhatsApp",
        summary: "Dinner confirmed",
        lockScreenSummary: "Message",
        actions: [],
        deepLink: "overseer://phone-inbox/wa-test",
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        dedupeKey: "wa-test",
      });
      const [original] = ledger.phoneErrands.listInboxItems();
      for (let index = 0; index < 201; index++) {
        ledger.phoneErrands.upsertInboxItem({
          ...original!,
          kind: "call_summary",
          itemId: "call-" + index,
          dedupeKey: "call-" + index,
          updatedAt: new Date(Date.parse(now) + index + 1).toISOString(),
        });
      }
      await inbox.next("phone_inbox.changed");
      expect(await send("get")).toMatchObject({
        ok: true,
        snapshot: { items: [{ itemId: "wa-test" }], unreadCount: 1, pendingDecisions: [] },
      });
      await deny("reply", {
        reply: {
          cardId: card.cardId,
          revision: card.revision,
          clientRequestId: "x",
          selectedOptionId: "yes",
          singleUseNonce: card.singleUseNonce,
        },
      });
      expect(
        await readParts(
          async (offset) => (await send("audio", { itemId: "wa-test", offset })).audio,
        ),
      ).toEqual(recording);
      recording = undefined;
      expect(await send("audio", { itemId: "wa-test", offset: 0 })).toMatchObject({
        ok: true,
        audio: { reason: "WhatsApp is offline." },
      });
      expect((await send("review", { itemId: "wa-test" })).ok).toBe(true);
      expect((await send("remove", { itemId: "wa-test" })).ok).toBe(true);
      expect(await send("audio", { itemId: "wa-test", offset: 0 })).toMatchObject({ ok: true });
      // Long transcripts must not push a frame past Android's 256 KiB limit.
      for (let index = 0; index < 40; index++)
        ledger.phoneErrands.upsertInboxItem({
          ...original!,
          itemId: "voice-" + index,
          dedupeKey: "voice-" + index,
          whatsappAudio: {
            attachmentId: "att_" + index,
            transcript: { status: "complete", text: "voice ".repeat(1_300) },
          },
        });
      let part = await send("get");
      const received: string[] = [];
      for (;;) {
        expect(JSON.stringify(part).length).toBeLessThan(256 * 1024);
        received.push(...part.snapshot.items.map((entry: { itemId: string }) => entry.itemId));
        if (!part.more) break;
        part = await inbox.next("phone_inbox.response");
      }
      expect(new Set(received).size).toBe(40);
      for (const itemId of received) ledger.phoneErrands.removeInboxItem(itemId);
      phoneLineControl.configureDevices({ outboundCompanionDeviceId: deviceId });
      external = true;
      await deny("get");
      external = false;
      expect((await send("get")).snapshot.pendingDecisions).toEqual([card]);
      const reply = {
        cardId: card.cardId,
        revision: card.revision,
        clientRequestId: "choice",
        selectedOptionId: "yes",
      };
      await deny("reply", { reply });
      await deny("reply", { reply: { ...reply, singleUseNonce: "wrong" } });
      expect(
        (await send("reply", { reply: { ...reply, singleUseNonce: card.singleUseNonce } })).result
          .status,
      ).toBe("accepted");
      const createdAt = new Date().toISOString();
      ledger.phoneErrands.upsertInboxItem({
        itemId: "alert",
        kind: "auth_alert",
        priority: "high",
        state: "unread",
        title: "Private",
        summary: "Warning",
        lockScreenSummary: "Open Overseer",
        actions: [],
        deepLink: "overseer://phone-inbox/alert",
        createdAt,
        updatedAt: createdAt,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        dedupeKey: "test-alert",
      });
      expect(await inbox.next("phone_inbox.changed")).toEqual({ type: "phone_inbox.changed" });
      expect((await send("get")).snapshot.pendingDecisions).toHaveLength(0);
      expect(JSON.stringify(ledger.replay(sessionId, 0))).not.toContain(card.singleUseNonce);
      const changeRole = async (
        fullLineDeviceId: string | null,
        outboundCompanionDeviceId: string | null,
      ) => {
        const { revision, ...line } = ledger.phoneLineSettings();
        const put = await fetch(`http://127.0.0.1:${service.port}/v1/settings/phone-line`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...line,
            expectedRevision: revision,
            fullLineDeviceId,
            outboundCompanionDeviceId,
          }),
        });
        expect(put.status).toBe(200);
      };
      for (const [full, companion] of [
        [deviceId, deviceId],
        [null, null],
      ] as const) {
        await changeRole(full, companion);
        expect(await inbox.next("phone_inbox.invalidated")).toEqual({
          type: "phone_inbox.invalidated",
        });
        if (full) await deny("get");
        else {
          expect((await send("get")).snapshot.items).toEqual([]);
          await deny("review", { itemId: "alert" });
          await deny("remove", { itemId: "alert" });
        }
        await changeRole(null, deviceId);
        expect((await send("get")).ok).toBe(true);
      }
      ledger.revokeAndroidDevice(deviceId);
      await deny("get");
    } finally {
      inbox.socket.close();
      await service.close();
      phoneLineControl.close();
      ledger.close();
    }
  });
});

function mobileActivityFixture(operatorCatalog?: ControlServiceOptions["operatorCatalog"]) {
  const ledger = new Ledger(":memory:");
  const issued = ledger.createAndroidEnrollmentTicket({
    origin: "https://overseer.example.ts/",
    displayName: "Skadi",
  });
  const qr = JSON.parse(issued.payload) as { ticket: string; displayName: string };
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const credential = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  ledger.enrollAndroidDevice({
    ticket: qr.ticket,
    deviceId,
    displayName: qr.displayName,
    credential,
  });
  const service = createControlService({
    ledger,
    operatorCatalog,
    authenticate: (request) => {
      const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
      if (supplied === "admin") return { kind: "admin" };
      const device = supplied ? ledger.authenticateAndroidDevice(supplied) : undefined;
      return device ? { kind: "device", deviceId: device.deviceId } : false;
    },
    listAndroidDevices: () => ledger.androidDevices(),
    revokeAndroidDevice: (id) => ledger.revokeAndroidDevice(id),
  });
  const base = `http://127.0.0.1:${service.port}`;
  const headers = { authorization: `Bearer ${credential}` };
  const activity = async () => {
    const response = await fetch(`${base}/v1/android/devices/activity`, {
      headers: { authorization: "Bearer admin" },
    });
    expect(response.status).toBe(200);
    return (await response.json()) as {
      nowMs: number;
      devices: Array<{
        deviceId: string;
        displayName: string | null;
        connected: boolean;
        lastHttpAtMs: number | null;
      }>;
    };
  };
  return { ledger, service, base, deviceId, headers, activity };
}

describe("mobile update activity", () => {
  test("mobile reminder and usage polls neither create nor extend update activity", async () => {
    const { ledger, service, base, deviceId, headers, activity } = mobileActivityFixture();
    const start = Date.now();
    using clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      ledger.startSessionConnection("mobile", "openai", "android", undefined, deviceId);
      const poll = async () => {
        for (const path of [
          "/v1/reminders",
          "/v1/usage?month=2026-12",
          "/v1/sessions/mobile/usage?callId=ended",
        ]) {
          expect((await fetch(base + path, { headers })).status).toBe(200);
        }
      };
      await poll();
      expect((await activity()).devices[0]).toMatchObject({ connected: false, lastHttpAtMs: null });

      expect((await fetch(`${base}/v1/sessions?view=library`, { headers })).status).toBe(200);
      expect((await activity()).devices[0]?.lastHttpAtMs).toBe(start);
      clock.mockReturnValue(start + 5_000);
      const created = await fetch(`${base}/v1/reminders`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Test", dueAt: new Date(start + 3_600_000).toISOString() }),
      });
      expect(created.status).toBe(201);
      clock.mockReturnValue(start + 90_000);
      await poll();
      expect((await activity()).devices[0]?.lastHttpAtMs).toBe(start + 5_000);
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("the answers of the phone line to the daemon's own question are no activity", async () => {
    const { ledger, service, base, deviceId, headers, activity } = mobileActivityFixture();
    const start = Date.now();
    using clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      service.phoneLineControl.setAuthorizedDeviceId(deviceId);
      const stream = await fetch(`${base}/v1/phone-line/commands/stream`, { headers });
      expect((await activity()).devices[0]?.lastHttpAtMs).toBe(start);

      clock.mockReturnValue(start + 90_000);
      const answer = { commandId: "ping", ok: true, timestamp: new Date(start).toISOString() };
      const ack = await fetch(`${base}/v1/phone-line/commands/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify(answer),
      });
      expect(ack.status).toBe(200);
      const { devices } = await activity();
      expect(devices[0]?.lastHttpAtMs).toBe(start);
      await stream.body?.cancel();
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("mobile work stays recent through overlapping requests and after completion", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<[]>();
    const { ledger, service, base, headers, activity } = mobileActivityFixture(async () => {
      entered.resolve();
      return release.promise;
    });
    const start = Date.now();
    using clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      const pending = fetch(`${base}/v1/settings/capabilities?includeFavorites=1`, { headers });
      await entered.promise;
      expect((await fetch(`${base}/v1/settings/defaults`, { headers })).status).toBe(200);
      clock.mockReturnValue(start + 90_000);
      expect((await activity()).devices[0]?.lastHttpAtMs).toBe(start + 90_000);
      release.resolve([]);
      expect((await pending).status).toBe(200);
      clock.mockReturnValue(start + 180_000);
      expect((await activity()).devices[0]?.lastHttpAtMs).toBe(start + 90_000);
    } finally {
      release.resolve([]);
      await service.close();
      ledger.close();
    }
  });

  test("reports live mobile device WebSocket and HTTP activity to admins only", async () => {
    const { ledger, service, base, deviceId, headers, activity } = mobileActivityFixture();
    const start = Date.now();
    using clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      expect((await fetch(`${base}/v1/android/devices/activity`)).status).toBe(401);
      expect((await fetch(`${base}/v1/android/devices/activity`, { headers })).status).toBe(403);
      const initial = await activity();
      expect(initial.devices).toEqual([
        expect.objectContaining({
          deviceId,
          displayName: "Skadi",
          connected: false,
          lastHttpAtMs: expect.any(Number),
        }),
      ]);

      const { socket: ws } = await SocketInbox.open(
        `ws://127.0.0.1:${service.port}/v1/control`,
        headers,
      );
      clock.mockReturnValue(start + 90_000);
      expect((await fetch(`${base}/v1/reminders`, { headers })).status).toBe(200);
      const live = await activity();
      expect(live.devices[0]?.connected).toBe(true);

      await new Promise<void>((resolve) => {
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close();
      });

      const afterClose = await activity();
      expect(afterClose.devices[0]?.connected).toBe(false);
      expect(afterClose.devices[0]?.lastHttpAtMs).toBe(start + 90_000);

      ledger.revokeAndroidDevice(deviceId);
      const afterRevoke = await activity();
      expect(afterRevoke.devices).toEqual([]);
    } finally {
      await service.close();
      ledger.close();
    }
  });
});

/** Reads a file part by part. Each must cross a 10 KB/s line within Android's 5 second ping. */
async function readParts(ask: (offset: number) => Promise<{ data?: string; nextOffset?: number }>) {
  const parts: Buffer[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const { data = "", nextOffset } = await ask(offset);
    expect(data.length).toBeLessThan(50_000);
    parts.push(Buffer.from(data, "base64"));
    offset = nextOffset;
  }
  return Buffer.concat(parts);
}

test("only the holder can renew an inline layout and the phone re-reads on a change", async () => {
  using clock = stoppedClock();
  const ledger = new Ledger(":memory:");
  enrollPhone(ledger, "phone");
  const conversation = conversationReader(ledger);
  const id = crypto.randomUUID();
  const sessionId = "session-1";
  const host = new VoiceScenes(
    { callTool: unavailable, callReadOnlyTool: unavailable },
    () => true,
  );
  const observed = spyOn(host, "observe");
  const reads: unknown[] = [];
  let same = true;
  const service = createControlService({
    ledger,
    conversation,
    authenticate: () => ({ kind: "device", deviceId: "phone" }),
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    voiceScenes: () => host,
    apparition: {
      callTool: unavailable,
      async callReadOnlyTool(_server, _name, args) {
        reads.push(args);
        return {
          trust: "untrusted",
          text: "",
          durationMs: 1,
          isError: false,
          data: same
            ? { unchanged: true }
            : {
                id,
                revision: 2,
                title: "Lunch",
                body: "",
                presented: false,
                scene: {
                  layout: "row",
                  position: "center",
                  motion: "none",
                  items: [{ id: "one", title: "Garden" }],
                },
              },
        };
      },
    },
  });
  const base = `127.0.0.1:${service.port}`;
  const client = await SocketInbox.open(`ws://${base}/v1/control`);
  try {
    client.socket.send(
      JSON.stringify({
        type: "start",
        sessionId,
        owner: "android",
        provider: "openai",
        sceneWatch: 1,
      }),
    );
    const { connectionEpoch } = await client.next("session");
    const { eventId } = append(ledger, sessionId, {
      type: "TaskDisplay",
      payload: { text: `[[apparition:${id}]]`, assets: [] },
      taskId: crypto.randomUUID(),
    });
    const layout = { id, revision: 1, items: [{ id: "one", bounds: [10, 20, 110, 220] }] };
    const post = () =>
      fetch(`http://${base}/v1/plugins/apparition/scene`, {
        method: "POST",
        body: JSON.stringify({
          sessionId,
          connectionEpoch,
          source: { sessionId, eventId },
          input: { type: "layout", ...layout },
        }),
      }).then((response) => response.json() as Promise<{ watch: string }>);
    const { watch } = await post();
    expect(watch).toBeString();
    const renew = (token: string) =>
      client.socket.send(JSON.stringify({ type: "scene.here", watch: token }));
    renew(watch);
    expect(await client.next("scene.seen")).toEqual({ type: "scene.seen", watch });
    await clock.pass(2000, client.socket);
    expect(observed).toHaveBeenCalledTimes(2);
    expect(reads).toEqual([{ id, revision: 1 }]);
    same = false;
    await clock.pass(2000, client.socket);
    expect(await client.next("scene.changed")).toEqual({ type: "scene.changed", watch });
    renew(watch);
    expect((await client.next("scene.changed")).watch).toBe(watch);
    expect(observed).toHaveBeenCalledTimes(2);
    const newer = await post();
    expect(observed).toHaveBeenCalledTimes(3);
    revokePhone(ledger, "phone");
    renew(newer.watch);
    await clock.pass(2000, client.socket);
    expect(observed).toHaveBeenCalledTimes(3);
    expect(reads).toHaveLength(2);
  } finally {
    client.socket.close();
    await service.close();
    conversation.close();
    ledger.close();
  }
});

test("a device opens and interacts only through a scene marker in its visible conversation", async () => {
  const ledger = new Ledger(":memory:");
  for (const device of ["phone", "tablet"]) enrollPhone(ledger, device);
  const conversation = conversationReader(ledger);
  const id = crypto.randomUUID();
  const marker = `[[apparition:${id}]]`;
  const state = {
    id,
    revision: 1,
    title: "Lunch",
    body: "",
    presented: false,
    scene: {
      layout: "row",
      motion: "none",
      position: "center",
      items: [{ id: "one", title: "Café" }],
    },
  };
  const reads: unknown[] = [];
  const writes: unknown[] = [];
  const outcome = { trust: "untrusted" as const, text: "", isError: false, durationMs: 1 };
  let beforeReturn: (() => void) | undefined;
  const host = new VoiceScenes(
    { callTool: unavailable, callReadOnlyTool: unavailable },
    () => true,
  );
  const observed = spyOn(host, "observe");
  const service = createControlService({
    voiceScenes: (_sessionId, _epoch, owner) => (owner === "android" ? host : undefined),
    ledger,
    conversation,
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    authenticate: (request) => ({ kind: "device", deviceId: request.headers.get("x-device")! }),
    apparition: {
      async callReadOnlyTool(server, name, args) {
        reads.push([server, name, args]);
        beforeReturn?.();
        return { ...outcome, data: state };
      },
      async callTool(server, name, args, options) {
        const action = (args as { type: string }).type === "action";
        const approved = await options?.authorize?.({
          ...server,
          tool: { name, inputSchema: {} },
          arguments: args as Record<string, unknown>,
          decision: action ? "require_approval" : "allow",
          permissionTier: action ? "ask" : "full_access",
        });
        if (!approved) throw new Error("Denied");
        writes.push([server, name, args]);
        return { ...outcome, data: { private: "not for the renderer" } };
      },
    },
  });
  const base = `127.0.0.1:${service.port}`;
  const inbox = await SocketInbox.open(`ws://${base}/v1/control`, { "x-device": "phone" });
  try {
    const sessionId = "session-1";
    inbox.socket.send(
      JSON.stringify({
        type: "start",
        sessionId,
        owner: "android",
        provider: "openai",
        actionApprovalCards: 1,
        pluginApprovalCards: 1,
      }),
    );
    const { connectionEpoch } = await inbox.next("session");
    const show = (leg: string, text = marker) => {
      const { eventId } = append(ledger, leg, {
        type: "TaskDisplay",
        payload: { text, assets: [] },
        taskId: crypto.randomUUID(),
      });
      return { sessionId: leg, eventId };
    };
    const source = show(sessionId);
    const post = (input: unknown, changes = {}, device = "phone") =>
      fetch(`http://${base}/v1/plugins/apparition/scene`, {
        method: "POST",
        headers: { "x-device": device },
        body: JSON.stringify({ sessionId, connectionEpoch, source, input, ...changes }),
      });
    const read = { id };
    const select = { id, revision: 1, type: "select", itemId: "one" };
    const target = { plugin: "apparition", server: "apparition" };
    expect(await (await post(read)).json()).toEqual(state);
    const layout = { id, revision: 1, items: [] };
    expect((await post({ ...layout, type: "layout" })).ok).toBe(true);
    expect(observed).toHaveBeenCalledWith(layout);
    await host.receive({ type: "open", generation: 1 }, () => true, undefined, crypto.randomUUID());
    expect((await post({ ...layout, type: "layout" })).ok).toBe(true);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(await (await post(select)).json()).toEqual({ ok: true });
    expect(writes).toEqual([[target, "interact", select]]);
    expect((await post(read, {}, "tablet")).status).toBe(403);
    expect((await post(read, { connectionEpoch: connectionEpoch + 1 })).status).toBe(403);
    expect((await post({ id: crypto.randomUUID() })).status).toBe(403);
    expect((await post(read, { source: show(sessionId, id) })).status).toBe(403);
    const user = append(ledger, sessionId, {
      type: "UserTurnFinal",
      payload: { text: marker, turnId: "copy" },
    });
    expect((await post(read, { source: { sessionId, eventId: user.eventId } })).status).toBe(403);
    startSession(ledger, "outside", { phoneCall: true });
    expect((await post(read, { source: show("outside") })).status).toBe(403);
    startSession(ledger, "desktop");
    const other = show("desktop");
    expect((await post(read, { source: { ...other, sessionId } })).status).toBe(403);
    expect(reads).toEqual([[target, "scene_state", read]]);
    expect(await (await post(read, { source: other })).json()).toEqual(state);

    // An action can ask, but only a separate answer to the card can approve it.
    const action = { ...select, type: "action", actionId: "book" };
    const pending = post(action, { source: other });
    let card;
    do {
      card = (await inbox.next("action.approval")).approval;
    } while (!card);
    expect(card.args).toMatchObject({ ...target, mcpTool: "interact" });
    expect(writes).toHaveLength(1);
    inbox.socket.send(
      JSON.stringify({
        ...command(connectionEpoch),
        source: "android",
        type: "ApprovalRespond",
        taskId: card.taskId,
        payload: { approvalId: card.approvalId, decision: "approve" },
      }),
    );
    expect(await (await pending).json()).toEqual({ ok: true });
    expect(writes).toEqual([
      [target, "interact", select],
      [target, "interact", action],
    ]);

    // A secret may be opened while the plugin is reading.
    beforeReturn = () => ledger.conversation.withhold("desktop");
    expect((await post(read, { source: other })).status).toBe(403);
    expect((await post(read, { source: other })).status).toBe(403);
    expect((await post(select, { source: other })).status).toBe(403);
    expect(writes).toHaveLength(2);
    expect(reads).toHaveLength(3);
    beforeReturn = () => revokePhone(ledger, "phone");
    expect((await post(read)).status).toBe(403);
    expect((await post(read)).status).toBe(403);
    expect((await post(select)).status).toBe(403);
    expect(reads).toHaveLength(4);
    expect(writes).toHaveLength(2);
  } finally {
    inbox.socket.close();
    await service.close();
    conversation.close();
    ledger.close();
  }
});

test("Apparition binds reads and approval-gated clicks to the connected desktop after a turn", async () => {
  const id = crypto.randomUUID();
  const target = { plugin: "apparition", server: "apparition" };
  const calls: unknown[] = [];
  const outcome = { trust: "untrusted" as const, text: "", isError: false, durationMs: 1 };
  let active = false;
  const service = createControlService({
    activeToolDispatches: () => (active ? [{ taskId: "unrelated", dispatchId: "other" }] : []),
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    authenticate: (req) =>
      req.headers.has("x-test-device") ? { kind: "device", deviceId: "mobile" } : { kind: "admin" },
    apparition: {
      async callReadOnlyTool(server, name, args) {
        calls.push([server, name, args]);
        return { ...outcome, data: { unchanged: true } };
      },
      async callTool(server, name, args, options) {
        if (
          !(await options?.authorize?.({
            ...server,
            tool: { name, inputSchema: {} },
            arguments: args as Record<string, unknown>,
            decision: "require_approval",
            permissionTier: "ask",
          }))
        )
          throw new Error("Denied");
        calls.push([server, name, args]);
        return { ...outcome, data: { private: "should not reach the renderer" } };
      },
    },
  });
  const base = `127.0.0.1:${service.port}`;
  const inbox = await SocketInbox.open(`ws://${base}/v1/control`, {
    "x-client-id": "desktop-test",
  });
  try {
    inbox.socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "session-1",
        owner: "desktop",
        provider: "openai",
        actionApprovalCards: 1,
        pluginApprovalCards: 1,
      }),
    );
    const { connectionEpoch } = await inbox.next("session");
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`http://${base}/v1/plugins/apparition/scene`, {
        method: "POST",
        headers: {
          "x-session-id": "session-1",
          "x-client-id": "desktop-test",
          "x-connection-epoch": String(connectionEpoch),
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const read = { id, revision: 1 };
    expect((await post(read, { "x-test-device": "yes" })).status).toBe(403);
    expect((await post(read, { "x-client-id": "other" })).status).toBe(403);
    expect((await post(read, { "x-connection-epoch": "0" })).status).toBe(403);
    expect((await post({ ...read, type: "action", itemId: "one" })).status).toBe(400);
    expect((await post({ ...read, tool: "play" })).status).toBe(400);
    expect(await (await post(read)).json()).toEqual({ unchanged: true });
    const action = { ...read, type: "action", itemId: "one", actionId: "play" };
    for (const decision of ["deny", "approve"]) {
      const result = post(action);
      let card;
      do {
        card = (await inbox.next("action.approval")).approval;
      } while (!card);
      expect(card.args).toMatchObject({ ...target, mcpTool: "interact" });
      expect(calls).toEqual([[target, "scene_state", read]]);
      active = !active;
      inbox.socket.send(
        JSON.stringify({
          ...command(connectionEpoch, decision),
          type: "ApprovalRespond",
          taskId: card.taskId,
          payload: { approvalId: card.approvalId, decision },
        }),
      );
      const response = await result;
      if (decision === "deny") expect(response.ok).toBe(false);
      else expect(await response.json()).toEqual({ ok: true });
    }
    expect(calls).toEqual([
      [target, "scene_state", read],
      [target, "interact", action],
    ]);
  } finally {
    inbox.socket.close();
    await service.close();
  }
});

test("an attached file reaches the app that shows its card, in parts, and no other", async () => {
  const picture = crypto.getRandomValues(new Uint8Array(200_000));
  const file = { name: "PNG image", size: picture.length };
  const clip = { name: "Video (MP4)", size: 9 };
  const service = createControlService({
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    authenticate: () => ({ kind: "admin" }),
    apparition: {
      callReadOnlyTool: async () => Promise.reject(new Error("Unused")),
      async callTool(server, name, args, options) {
        await options?.authorize?.({
          ...server,
          tool: { name, inputSchema: {} },
          arguments: args as Record<string, unknown>,
          decision: "require_approval",
          permissionTier: "ask",
          message: {
            kind: "chat",
            service: "WhatsApp",
            recipient: { kind: "person", name: "Mara" },
            text: "",
            attachments: [
              { ...file, preview: "image" },
              { ...clip, preview: "video" },
            ],
            mayAlreadyBeSent: true,
            hiddenCharacters: false,
          },
          files: new Map([[0, picture]]),
        });
        throw new Error("Not sent");
      },
    },
  });
  const base = `127.0.0.1:${service.port}`;
  const open = async (clientId: string, sessionId: string, capabilities = {}) => {
    const inbox = await SocketInbox.open(`ws://${base}/v1/control`, { "x-client-id": clientId });
    inbox.socket.send(
      JSON.stringify({
        type: "start",
        sessionId,
        owner: "desktop",
        provider: "openai",
        actionApprovalCards: 1,
        pluginApprovalCards: 1,
        messageApprovalCards: 1,
        chatApprovalCards: 1,
        ...capabilities,
      }),
    );
    const { connectionEpoch, cardLanguage } = await inbox.next("session");
    const show = async () => {
      void fetch(`http://${base}/v1/plugins/apparition/scene`, {
        method: "POST",
        headers: {
          "x-session-id": sessionId,
          "x-client-id": clientId,
          "x-connection-epoch": String(connectionEpoch),
        },
        body: JSON.stringify({
          id: "12345678-1234-4123-8123-123456789abc",
          revision: 1,
          type: "action",
          itemId: "one",
          actionId: "play",
        }),
      }).catch(() => undefined);
      let card;
      do {
        card = (await inbox.next("action.approval")).approval;
      } while (!card);
      return card;
    };
    const ask = async (approvalId: string, offset: number) => {
      inbox.socket.send(
        JSON.stringify({
          type: "approval.file.request",
          requestId: "one",
          sessionId,
          approvalId,
          index: 0,
          offset,
        }),
      );
      return inbox.next("approval.file.response");
    };
    return { inbox, show, ask, cardLanguage };
  };
  const current = await open("current", "session-1", {
    approvalFilePreviews: 2,
    chatRepeatWarnings: 1,
    approvalCardLanguage: 1,
  });
  const older = await open("older", "session-2");
  const noVideo = await open("no-video", "session-3", { approvalFilePreviews: 1 });
  try {
    // An older app refuses what it does not know.
    expect([current.cardLanguage, older.cardLanguage]).toEqual(["en", undefined]);
    const card = await current.show();
    expect(card.args.message.attachments).toEqual([
      { ...file, preview: "image" },
      { ...clip, preview: "video" },
    ]);
    expect(card.args.message.mayAlreadyBeSent).toBe(true);
    // An older app refuses a card with a field or a value that it does not know.
    const olderCard = await older.show();
    const known = olderCard.args.message;
    expect(known.attachments).toEqual([file, clip]);
    expect(known).not.toHaveProperty("mayAlreadyBeSent");
    expect((await noVideo.show()).args.message.attachments).toEqual([
      { ...file, preview: "image" },
      clip,
    ]);

    const received = await readParts((offset) => current.ask(card.approvalId, offset));
    expect(received.equals(picture)).toBeTrue();
    expect(await older.ask(card.approvalId, 0)).toMatchObject({
      reason: "This file is no longer waiting for approval.",
    });
  } finally {
    current.inbox.socket.close();
    older.inbox.socket.close();
    noVideo.inbox.socket.close();
    await service.close();
  }
});
