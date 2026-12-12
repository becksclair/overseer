import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReminderCreateCard } from "./reminder-create-card.tsx";

const pending = {
  state: "pending" as const,
  approvalId: "daemon:reminder-create:synthetic",
  taskId: "task-1",
  title: "Synthetic dentist call",
  dueAt: "2030-01-03T14:30:00.000Z",
  timezone: "America/New_York",
  expiresAt: Date.now() + 60_000,
};
const render = (overrides: Partial<typeof pending> = {}) =>
  renderToStaticMarkup(
    <ReminderCreateCard create={{ ...pending, ...overrides }} respond={async () => {}} />,
  );

test("a pending reminder shows its exact title, instant and zone with Allow once and Deny", () => {
  const html = render();
  expect(html).toContain("Synthetic dentist call");
  // 14:30Z is 09:30 in New York in January.
  expect(html).toMatch(/9:30[^<]*GMT-5[^<]*\(America\/New_York\)/);
  expect(html).toContain("can&#x27;t be taken back");
  expect(html).toContain(">Allow once</button>");
  expect(html).toContain(">Deny</button>");
});

test("the two 01:30s of a clock change and set seconds stay distinct", () => {
  // Both are 01:30 in New York on the night clocks go back.
  expect(render({ dueAt: "2030-11-03T05:30:00.000Z" })).toContain("GMT-4");
  expect(render({ dueAt: "2030-11-03T06:30:00.000Z" })).toContain("GMT-5");
  expect(render({ dueAt: "2030-01-03T14:30:05.250Z" })).toContain("9:30:05.250");
});

test("a long title is shown whole", () => {
  const title = `Synthetic ${"long ".repeat(90)}title`.trim();
  expect(render({ title })).toContain(title);
});

test("a title keeps its internal spacing", () => {
  expect(render({ title: "Gate  B  then  C" })).toContain(
    '<dd class="action-approval-card__verbatim">Gate  B  then  C</dd>',
  );
});

test("a resolved reminder shows only its outcome", () => {
  const html = renderToStaticMarkup(
    <ReminderCreateCard
      create={{ state: "resolved", approvalId: pending.approvalId, outcome: "elapsed" }}
      respond={async () => {}}
    />,
  );
  expect(html).toContain("That time passed before you answered");
  expect(html).not.toContain("<button");
});
