import { z } from "zod";

export const pictureProvider = z.enum(["openai", "google"]);
export type PictureProvider = z.infer<typeof pictureProvider>;
export const pictureQuality = z.enum(["auto", "low", "medium", "high", "xhigh", "max"]);
export const googleSize = z.enum(["auto", "1K", "2K", "4K", "8K"]);
export const openaiSize = z.union([z.literal("auto"), z.string().regex(/^[1-9]\d*x[1-9]\d*$/)]);
export const pictureDefaults = z.strictObject({
  create: pictureProvider,
  edit: pictureProvider,
  retouchStyle: z.string().optional(),
  quality: pictureQuality,
  openaiSize: openaiSize,
  googleSize: googleSize,
});
export const pictureSettingsSchema = pictureDefaults.extend({
  revision: z.int().nonnegative(),
  openai: z.enum(["shared", "custom"]),
  google: z.boolean(),
});
export type PictureSettings = z.infer<typeof pictureSettingsSchema>;
const key = z
  .string()
  .trim()
  .min(1)
  .regex(/^[!-~]+$/)
  .nullable()
  .optional();
export const pictureChangeSchema = pictureDefaults.partial().extend({
  revision: z.int().nonnegative(),
  openaiKey: key,
  googleKey: key,
});
export type PictureChange = z.infer<typeof pictureChangeSchema>;
