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

test.each([
  {
    locale: "en",
    told: ["you can say who you are and that you can help", "you look after the matter for her"],
  },
  {
    locale: "es-ES",
    told: ["le puedes decir quién eres y que puedes ayudar", "te ocupas del asunto por ella"],
  },
  { locale: "it-IT", told: ["puoi dire chi sei e che puoi aiutare tu", "te ne occupi per lei"] },
] as const)("only on a call that came in she says for whom she answers ($locale)", (one) => {
  const { locale, told } = one;
  const context = (callDirection: "inbound" | "outbound", goalCall = false) =>
    buildPhoneCallContextBlock({ callDirection, goalCall, locale, allowOwnerEscalation: false });
  for (const words of told) {
    expect(context("inbound")).toContain(words);
    for (const goalCall of [false, true])
      expect(context("outbound", goalCall)).not.toContain(words);
  }
});

test.each([
  ["en", "to hang up cleanly", "Do not substitute a memory search"],
  ["es-ES", "para colgar bien", "Una búsqueda en los recuerdos no lo sustituye"],
  // What she does on an Italian call back stands in its hint.
  ["it-IT", "per chiudere bene", undefined],
] as const)(
  "the controls of a call and what to do when somebody rings back are in its language (%s)",
  (locale, controls, callback) => {
    const context = buildPhoneCallContextBlock({
      callDirection: "inbound",
      locale,
      allowOwnerEscalation: false,
      inboundCallbackHint: "The hint",
    });
    expect(context).toContain(controls);
    expect(context.includes("For a return call")).toBe(locale === "en");
    expect(context.includes("Phone call controls available")).toBe(locale === "en");
    if (callback) expect(context).toContain(callback);
  },
);
