type ControlBootstrap = {
  mode: "start" | "resume";
  sessionId: string;
  clientId: string;
  afterSequence: number;
};

type Availability = { available: true } | { available: false; reason: string };

interface Window {
  overseer: {
    createCall(
      sdp: string,
    ): Promise<
      { available: true; answerSdp: string; callId: string } | { available: false; reason: string }
    >;
    sideband(callId: string): Promise<Record<string, unknown>>;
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
