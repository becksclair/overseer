import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionSummary } from "./settings-workspace.tsx";
import type { SettingsScope } from "./voice-defaults.ts";

const next = {
  personaId: "sky",
  personaName: "Kate",
  voice: "Marin",
  voiceModel: "gpt-live-1.2",
  pacing: "Balanced",
  brain: "Brain A",
  effort: "xhigh",
} satisfies SettingsScope["next"];

test("the summary stays absent until it knows the session or the defaults", () => {
  expect(renderToStaticMarkup(<SessionSummary active={false} unsaved={[]} />)).toBe("");
});

test("a new chat shows its acknowledged identity and pacing, including the readable effort", () => {
  const view = renderToStaticMarkup(<SessionSummary active={false} next={next} unsaved={[]} />);
  expect(view).toContain("Next time you talk");
  expect(view).toContain('data-persona="sky"');
  expect(view).toContain("Balanced");
  expect(view).toContain("Extra High");
  expect(view).not.toContain("In this call");
});

const drawsWaves = (personaId: string) =>
  /settings-portrait"[^>]*><svg/.test(
    renderToStaticMarkup(
      <SessionSummary active={false} next={{ ...next, personaId }} unsaved={[]} />,
    ),
  );

test("every persona has the portrait, and only the plain one draws the waves", () => {
  const personas = ["sky", "marta", "renata", "marta-public", "base"];
  expect(personas.filter(drawsWaves)).toEqual(["base"]);
});

test("active persona stays distinct from a new default without inventing a current voice", () => {
  const session = { sessionId: "abc", personaId: "marta", personaName: "Marta" };
  const view = renderToStaticMarkup(
    <SessionSummary active session={session} next={next} unsaved={[]} />,
  );
  const [current, future] = view.split("Next time you talk");
  expect(current).toContain("In this call");
  expect(current).toContain('data-persona="marta"');
  expect(current).not.toContain("Kate");
  expect(current).not.toContain("Marin");
  expect(future).toContain("Kate");
  expect(future).toContain("Marin");
});
