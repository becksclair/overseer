import { z } from "zod";

export const apparitionMarker =
  /\[\[apparition:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\]\]/gi;
export function withoutApparition(text: string) {
  return text.replace(apparitionMarker, "").trim();
}
export const apparitionFallback = "The result is in the chat.";

const id = z.uuid();
const revision = z.int().positive();
const key = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const interaction = { id, revision, itemId: key };

export const apparitionLayoutSchema = z.strictObject({
  id,
  revision,
  selected: key.optional(),
  items: z
    .array(
      z.strictObject({
        id: key,
        bounds: z
          .tuple([z.int(), z.int(), z.int(), z.int()])
          .refine(([l, t, r, b]) => r > l && b > t),
      }),
    )
    .max(3),
});
export type ApparitionLayout = z.infer<typeof apparitionLayoutSchema>;

export const apparitionRequestSchema = z.union([
  apparitionLayoutSchema.extend({ type: z.literal("layout") }),
  z.strictObject({ id, revision: revision.optional() }),
  z.strictObject({ ...interaction, type: z.literal("select") }),
  z.strictObject({ ...interaction, type: z.literal("action"), actionId: key }),
]);
export type ApparitionRequest = z.infer<typeof apparitionRequestSchema>;

/** The connection asking now and the message that showed the scene can be on different legs. */
export const deviceSceneRequestSchema = z.strictObject({
  sessionId: z.string().min(1),
  connectionEpoch: z.int().positive(),
  source: z.strictObject({ sessionId: z.string().min(1), eventId: z.string().min(1) }),
  input: apparitionRequestSchema,
});
export type DeviceSceneRequest = z.infer<typeof deviceSceneRequestSchema>;

const item = z.object({
  id: key,
  title: z.string(),
  subtitle: z.string().optional(),
  detail: z.string().optional(),
  image: z
    .string()
    .max(160_000)
    .regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/)
    .optional(),
  actions: z
    .array(z.object({ id: key, label: z.string() }))
    .max(4)
    .optional(),
});

export const apparitionStateSchema = z.union([
  z.strictObject({ unchanged: z.literal(true) }),
  z.object({
    id,
    revision,
    title: z.string(),
    body: z.string(),
    presented: z.boolean(),
    scene: z.object({
      layout: z.enum(["row", "arc", "fan"]),
      position: z.enum(["left", "center", "right"]),
      motion: z.enum(["none", "deal"]),
      items: z.array(item).min(1).max(3),
      selected: key.optional(),
    }),
  }),
]);
export type ApparitionState = z.infer<typeof apparitionStateSchema>;
