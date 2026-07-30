type BubbleAvailability = { available: true } | { available: false; reason: string };
type BubblePresentation = {
  active: boolean;
  visible: boolean;
  activity: "idle" | "listening" | "thinking" | "speaking";
  text: string;
  audio: { low: number; mid: number; high: number; overall: number };
};

interface Window {
  overseerBubble: {
    hide(): Promise<BubbleAvailability>;
    end(): Promise<BubbleAvailability>;
    regions(
      rectangles: unknown,
    ): Promise<BubbleAvailability & { status?: string; generation?: number; rectCount?: number }>;
    onPresentation(listener: (presentation: BubblePresentation) => void): () => void;
  };
}
