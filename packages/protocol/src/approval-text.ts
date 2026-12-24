import { z } from "zod";

// As on reminder cards, keep joiners for language and emoji, but reject hidden
// formatting, blank fillers and unrenderable text. Bodies also allow tabs and newlines.
const hiddenText =
  /(?![\t\r\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u034F\u115F\u1160\u3164\uFFA0]/u;
export const approvalText = z
  .string()
  .min(1)
  .refine((value) => /[^\s\p{Default_Ignorable_Code_Point}]/u.test(value), "Enter visible text.")
  .refine((value) => !hiddenText.test(value), "Remove hidden control or formatting characters.");
/** Someone else's words on a card, which may be empty. The sender removes what a reader cannot see. */
export const quotedText = z
  .string()
  .refine((value) => !hiddenText.test(value), "Remove hidden control or formatting characters.");
export const approvalLine = approvalText
  .refine((value) => !/[\t\r\n\p{Zl}\p{Zp}]/u.test(value), "Use one line without tabs.")
  .refine((value) => value === value.trim(), "Remove leading or trailing spaces.");
