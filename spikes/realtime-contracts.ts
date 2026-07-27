const openAiKey = process.env.OPENAI_API_KEY;
const geminiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY;

async function openAi(): Promise<Record<string, unknown>> {
  if (!openAiKey) return { live: false, reason: "OPENAI_API_KEY is absent" };
  const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { Authorization: `Bearer ${openAiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      session: { type: "realtime", model: "gpt-realtime", output_modalities: ["audio"] },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json()) as Record<string, unknown>;
  return {
    live: true,
    pass: response.ok && typeof body.value === "string",
    status: response.status,
    clientSecretIssued: typeof body.value === "string",
    expiresAtPresent: typeof body.expires_at === "number",
  };
}

async function gemini(): Promise<Record<string, unknown>> {
  if (!geminiKey) return { live: false, reason: "Gemini API key is absent" };
  const tokenResponse = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/auth_tokens",
    {
      method: "POST",
      headers: { "x-goog-api-key": geminiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(Date.now() + 30 * 60_000).toISOString(),
        newSessionExpireTime: new Date(Date.now() + 60_000).toISOString(),
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const token = (await tokenResponse.json()) as { name?: string };
  if (!tokenResponse.ok || !token.name) {
    return {
      live: true,
      pass: false,
      tokenStatus: tokenResponse.status,
      reason: "ephemeral token mint failed",
    };
  }
  const endpoint =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
  const socket = new WebSocket(`${endpoint}?access_token=${encodeURIComponent(token.name)}`);
  return await new Promise((resolve) => {
    let setupComplete = false;
    let toolCallReceived = false;
    let toolResponseSent = false;
    let audioChunks = 0;
    let outputTranscript = "";
    let resumableUpdate = false;
    const timeout = setTimeout(() => {
      socket.close();
      resolve({
        live: true,
        pass: false,
        reason: "live turn timeout",
        setupComplete,
        toolCallReceived,
        toolResponseSent,
        audioChunks,
      });
    }, 30_000);
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          setup: {
            model: "models/gemini-3.1-flash-live-preview",
            generationConfig: { responseModalities: ["AUDIO"] },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            sessionResumption: {},
            tools: [
              {
                functionDeclarations: [
                  {
                    name: "overseer_probe",
                    description: "Return the fixed Overseer transport-spike result.",
                    parameters: { type: "OBJECT", properties: {} },
                  },
                ],
              },
            ],
          },
        }),
      ),
    );
    socket.addEventListener("message", (message) => {
      const value = JSON.parse(String(message.data)) as {
        setupComplete?: unknown;
        toolCall?: { functionCalls?: Array<{ id?: string; name?: string }> };
        serverContent?: {
          turnComplete?: boolean;
          outputTranscription?: { text?: string };
          modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> };
        };
        sessionResumptionUpdate?: { resumable?: boolean };
      };
      if ("setupComplete" in value) {
        setupComplete = true;
        socket.send(
          JSON.stringify({
            clientContent: {
              turns: [
                {
                  role: "user",
                  parts: [{ text: "Call overseer_probe exactly once, then say ready." }],
                },
              ],
              turnComplete: true,
            },
          }),
        );
      }
      if (value.toolCall?.functionCalls?.length) {
        toolCallReceived = true;
        socket.send(
          JSON.stringify({
            toolResponse: {
              functionResponses: value.toolCall.functionCalls.map((call) => ({
                id: call.id,
                name: call.name,
                response: { result: "OVERSEER_TOOL_OK" },
              })),
            },
          }),
        );
        toolResponseSent = true;
      }
      if (value.serverContent?.outputTranscription?.text) {
        outputTranscript += value.serverContent.outputTranscription.text;
      }
      audioChunks +=
        value.serverContent?.modelTurn?.parts?.filter((part) => part.inlineData?.data).length ?? 0;
      resumableUpdate ||= value.sessionResumptionUpdate?.resumable === true;
      if (value.serverContent?.turnComplete && toolResponseSent) {
        clearTimeout(timeout);
        socket.close();
        resolve({
          live: true,
          pass: setupComplete && toolCallReceived && toolResponseSent && audioChunks > 0,
          ephemeralTokenIssued: true,
          setupComplete,
          toolCallReceived,
          toolResponseSent,
          audioChunks,
          outputTranscript,
          resumableUpdate,
        });
      }
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      resolve({ live: true, pass: false, reason: "websocket error" });
    });
  });
}

const [openai, google] = await Promise.all([openAi(), gemini()]);
console.log(
  JSON.stringify({ recordedAt: new Date().toISOString(), openai, gemini: google }, null, 2),
);
if (!("pass" in openai && openai.pass === true && "pass" in google && google.pass === true)) {
  process.exitCode = 1;
}
