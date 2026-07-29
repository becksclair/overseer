type ControlBootstrap = {
  mode: "start" | "resume";
  sessionId: string;
  provider: "openai" | "gemini";
  clientId: string;
  afterSequence: number;
};

type Availability = { available: true } | { available: false; reason: string };
type VoiceProvider =
  | { provider: "openai"; available: true }
  | { provider: "gemini"; available: true; model: string }
  | { provider: "gemini"; available: false; reason: string };
type SettingsResponse =
  | { available: true; body: unknown }
  | { available: false; reason: string; status?: number; code?: string };

interface Window {
  overseer: {
    createCall(
      sdp: string,
    ): Promise<{ available: true; answerSdp: string } | { available: false; reason: string }>;
    endCall(identity: { sessionId: string; connectionEpoch: number }): Promise<SettingsResponse>;
    voice: { provider(): Promise<VoiceProvider> };
    gemini: {
      start(identity: { sessionId: string; connectionEpoch: number }): Promise<Availability>;
      sendAudio(audio: {
        mimeType: string;
        data: string;
      }): Promise<{ accepted: boolean; reason?: string }>;
      close(): Promise<{ closed: boolean }>;
      onEvent(listener: (message: string) => void): () => void;
    };
    settings: {
      capabilities(): Promise<SettingsResponse>;
      defaults(): Promise<SettingsResponse>;
      updateDefaults(body: unknown): Promise<SettingsResponse>;
      session(sessionId: string): Promise<SettingsResponse>;
      updateSession(sessionId: string, body: unknown): Promise<SettingsResponse>;
    };
    history: {
      catalog(): Promise<SettingsResponse>;
      preview(clientId: string, scope: unknown): Promise<SettingsResponse>;
      retry(clientId: string, deletionOperationId: string): Promise<SettingsResponse>;
    };
    control: {
      connect(bootstrap: ControlBootstrap): Promise<Availability>;
      send(message: unknown): Promise<{
        sent: boolean;
        duplicate?: boolean;
        uncertain?: boolean;
        reason?: string;
        outcome?: unknown;
      }>;
      disconnect(): Promise<{ disconnected: boolean }>;
      onMessage(listener: (message: string) => void): () => void;
      onStatus(listener: (message: string) => void): () => void;
    };
  };
  runSpike(): Promise<unknown>;
}
