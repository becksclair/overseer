import { expect, test } from "bun:test";
import { buildPhoneCallContextBlock } from "./phone-call-prompt.ts";

test.each(["en", "es-ES", "it-IT"] as const)(
  "only a call she placed says a code that was sent for it (%s)",
  (locale) => {
    const { given, kept } = {
      en: { given: "Then say it, or key it in", kept: "stay there" },
      "es-ES": { given: "Después dilo, o márcalo", kept: "no salen de ahí" },
      "it-IT": { given: "Poi dillo, o digitalo", kept: "restano lì" },
    }[locale];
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
