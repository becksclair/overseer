export type OpenAiRealtimeEvent = {
  type: string;
  event_id?: string;
  [key: string]: unknown;
};

export type BargeInController = {
  cancelResponse: () => OpenAiRealtimeEvent;
  clearOutputBuffer: () => OpenAiRealtimeEvent;
};

/** Events sent on the OpenAI Realtime data channel when the operator interrupts audio. */
export function createBargeInController(): BargeInController {
  return {
    cancelResponse: () => ({ type: "response.cancel" }),
    clearOutputBuffer: () => ({ type: "output_audio_buffer.clear" }),
  };
}

export function parseRealtimeEvent(data: string): OpenAiRealtimeEvent | undefined {
  try {
    const value = JSON.parse(data) as unknown;
    if (
      !value ||
      typeof value !== "object" ||
      typeof (value as { type?: unknown }).type !== "string"
    )
      return undefined;
    return value as OpenAiRealtimeEvent;
  } catch {
    return undefined;
  }
}

export function sidebandUrl(callId: string): string {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(callId)) throw new Error("Invalid Realtime call ID");
  return `wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`;
}

export async function mintClientSecret(
  apiKey: string,
  signal?: AbortSignal,
): Promise<{ value: string; expiresAt?: number }> {
  const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      session: {
        type: "realtime",
        model: "gpt-realtime",
        output_modalities: ["audio"],
        audio: { output: { voice: "marin" } },
      },
    }),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  const body = (await response.json()) as { value?: string; expires_at?: number };
  if (!response.ok || !body.value)
    throw new Error(`OpenAI client secret request failed with HTTP ${response.status}`);
  return { value: body.value, expiresAt: body.expires_at };
}
