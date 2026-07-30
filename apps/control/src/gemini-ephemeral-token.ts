import { GEMINI_OPERATOR_TOOLS } from "@overseer/provider-gemini";

export const ANDROID_GEMINI_MODEL = "models/gemini-3.1-flash-live-preview";
export const GEMINI_EPHEMERAL_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/auth_tokens";

export type GeminiEphemeralToken = {
  token: string;
  model: typeof ANDROID_GEMINI_MODEL;
  expiresAt: string;
};

export function createGeminiEphemeralTokenIssuer(options: {
  apiKey: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => Date;
}) {
  if (!options.apiKey.trim()) throw new Error("GEMINI_API_KEY is required");
  const request = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  return async (): Promise<GeminiEphemeralToken> => {
    const issuedAt = now();
    const expiresAt = new Date(issuedAt.getTime() + 30 * 60_000).toISOString();
    const response = await request(GEMINI_EPHEMERAL_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": options.apiKey },
      body: JSON.stringify({
        uses: 1,
        expireTime: expiresAt,
        newSessionExpireTime: new Date(issuedAt.getTime() + 60_000).toISOString(),
        bidiGenerateContentSetup: {
          model: ANDROID_GEMINI_MODEL,
          generationConfig: { responseModalities: ["AUDIO"] },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: GEMINI_OPERATOR_TOOLS,
          historyConfig: { initialHistoryInClientContent: true },
        },
        fieldMask:
          "model,generationConfig.responseModalities,inputAudioTranscription,outputAudioTranscription,tools,historyConfig.initialHistoryInClientContent",
      }),
    });
    if (!response.ok) throw new Error(`Gemini token provisioning failed (${response.status})`);
    const value = (await response.json()) as { name?: unknown };
    if (typeof value.name !== "string" || value.name.length < 16 || value.name.length > 4096)
      throw new Error("Gemini token provisioning returned an invalid token");
    return { token: value.name, model: ANDROID_GEMINI_MODEL, expiresAt };
  };
}
