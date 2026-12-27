export type DeliveryThread = { threadGeneration: number; contextEpoch: number };

/**
 * The same message about results, as one of another thread of its conversation. The updates in a
 * delivery name their thread as well, and an app refuses a message whose parts do not agree.
 */
export const asOfThread = <T>(message: T, { threadGeneration, contextEpoch }: DeliveryThread) =>
  JSON.parse(
    JSON.stringify(message, (key, value: unknown) => {
      if (key === "threadGeneration" || key === "expectedThreadGeneration") return threadGeneration;
      return key === "contextEpoch" || key === "expectedContextEpoch" ? contextEpoch : value;
    }),
  ) as T;
