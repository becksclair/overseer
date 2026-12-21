type BubbleAvailability = { available: true } | { available: false; reason: string };
type BubbleSnapshotState = {
  active: boolean;
  appName?: string;
  message?: string;
};
type BubblePresentation = {
  active: boolean;
  visible: boolean;
  compact?: boolean;
  activity: import("@overseer/ui").VoiceOrbActivity;
  text: string;
  working?: boolean;
  audio: { low: number; mid: number; high: number; overall: number };
  snapshot?: BubbleSnapshotState;
  camera?: { active: boolean };
  analysisMode?: boolean;
};

interface Window {
  overseerBubble: {
    hide(): Promise<BubbleAvailability>;
    end(): Promise<BubbleAvailability>;
    snap(): Promise<BubbleAvailability>;
    clearSnapshot(): Promise<BubbleAvailability>;
    stopCamera(): Promise<BubbleAvailability>;
    regions(
      rectangles: unknown,
    ): Promise<BubbleAvailability & { status?: string; generation?: number; rectCount?: number }>;
    onPresentation(listener: (presentation: BubblePresentation) => void): () => void;
  };
}
