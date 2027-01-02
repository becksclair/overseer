import { z } from "zod";

const time = z.iso.datetime();
export const count = z.int().nonnegative();
/** How a phone describes one of its files. */
export const phoneFileRow = z.strictObject({
  /** Its row in the media store of the phone. */
  id: count,
  name: z.string(),
  /** From the top of the shared storage, such as "DCIM/Camera". */
  folder: z.string(),
  type: z.string(),
  bytes: count,
  takenAt: time.optional(),
  /** Unknown if the media store holds no time that can be. */
  addedAt: time.optional(),
  width: count.optional(),
  height: count.optional(),
  seconds: z.number().nonnegative().optional(),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
});
export type PhoneFileRow = z.infer<typeof phoneFileRow>;
