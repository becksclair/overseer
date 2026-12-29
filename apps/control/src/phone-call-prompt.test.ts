import { expect, test } from "bun:test";
import { buildPhoneCallContextBlock } from "./phone-call-prompt.ts";

test.each(["en", "es-ES"] as const)(
  "only a call she placed says a code that was sent for it (%s)",
  (locale) => {
    const given = locale === "en" ? "Then say it, or key it in" : "Después dilo, o márcalo";
    const kept = locale === "en" ? "stay there" : "no salen de ahí";
    const context = (callDirection: "inbound" | "outbound", goalCall: boolean) =>
      buildPhoneCallContextBlock({ callDirection, goalCall, locale, allowOwnerEscalation: false });

    for (const goalCall of [false, true]) {
      expect(context("outbound", goalCall)).toContain(given);
      expect(context("outbound", goalCall)).not.toContain(kept);
    }
    expect(context("inbound", false)).toContain(kept);
    expect(context("inbound", false)).not.toContain(given);
  },
);
