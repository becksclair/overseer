/** Characters an approval card cannot show, or that could make its text read as something else. */
export const HIDDEN_CONTROL_CHARS =
  /(?![\t\r\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u034F\u115F\u1160\u3164\uFFA0]/gu;
export const LINE_BREAK_CHARS = /[\t\r\n\p{Zl}\p{Zp}]+/gu;
