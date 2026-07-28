type ControlBootstrap = {
  mode: "start" | "resume";
  sessionId: string;
  clientId: string;
  afterSequence: number;
};

type Availability = { available: true } | { available: false; reason: string };
type SettingsResponse =
  | { available: true; body: unknown }
  | { available: false; reason: string; status?: number; code?: string };

interface Window {
  overseer: {
    createCall(
      sdp: string,
    ): Promise<{ available: true; answerSdp: string } | { available: false; reason: string }>;
    endCall(identity: { sessionId: string; connectionEpoch: number }): Promise<SettingsResponse>;
    settings: {
      capabilities(): Promise<SettingsResponse>;
      defaults(): Promise<SettingsResponse>;
      updateDefaults(body: unknown): Promise<SettingsResponse>;
      session(sessionId: string): Promise<SettingsResponse>;
      updateSession(sessionId: string, body: unknown): Promise<SettingsResponse>;
    };
    control: {
      connect(bootstrap: ControlBootstrap): Promise<Availability>;
      send(message: unknown): Promise<{
        sent: boolean;
        duplicate?: boolean;
        uncertain?: boolean;
        reason?: string;
      }>;
      disconnect(): Promise<{ disconnected: boolean }>;
      onMessage(listener: (message: string) => void): () => void;
      onStatus(listener: (message: string) => void): () => void;
    };
  };
  runSpike(): Promise<unknown>;
}
