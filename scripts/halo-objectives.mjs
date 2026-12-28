import { cardLine, purchase } from "./halo-owner-cards.mjs";
import { resizeTo } from "./halo-page.mjs";
import assert from "node:assert/strict";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";
import { lampDetail, objectiveList } from "../packages/ui/src/objectives-panel-fixture.ts";
import { OWN } from "./halo-one-conversation.mjs";

/** One question with a later update. Only the question should be shown on the way back. */
export async function proveObjectives(page, { served, theme, picture, name }) {
  const shot = (state) => picture(name === "desktop" ? state : `${name}-${state}`);
  const daemon = createFakeConversation({ leg: { sessionId: OWN }, now: Date.now() - 22 * 60000 });
  const question = "The shop offered credit. Should I ask for a refund instead?";
  const [, asked] = daemon.ask(OWN, "How is the lamp return going?", question);
  const [, update] = daemon.ask(
    OWN,
    "When do they need an answer?",
    "They’ll hold the offer until Friday.",
  );
  asked.objectives = update.objectives = [
    { id: "lamp", title: "Old title" },
    { id: "gone", title: "Deleted" },
  ];
  const waitingFor = { kind: "owner", text: question, eventId: asked.eventId };
  const item = {
    ...objectiveList[1],
    lastCheck: undefined,
    latest: "The shop received the parcel.",
    waitingFor,
    nextWakeAt: undefined,
  };
  const objective = {
    ...lampDetail.objective,
    waitingFor: { ...lampDetail.objective.waitingFor, ...waitingFor },
    latest: { ...lampDetail.objective.latest, text: item.latest },
    lastCheck: undefined,
    failedChecks: undefined,
    nextWakeAt: undefined,
  };
  let list = { enabled: false, objectives: [item] };
  let current = objective;
  await page.exposeFunction("qaObjectives", ({ action, id, body }) => {
    if (action === "list") return list;
    assert.equal(id, "lamp");
    if (action === "update" || action === "end") {
      assert.equal(body.expectedRevision, objective.revision);
      return {
        ok: false,
        reason: current.state === "done" ? "ended" : "conflict",
        current: { ...current, revision: objective.revision + 1 },
      };
    }
    return { ...lampDetail, objective };
  });
  served.serve(daemon);
  await page.reload();
  const chat = page.locator(".chat-timeline");
  await chat.getByText(question).waitFor();
  const trigger = page.locator(".objectives-trigger");
  const links = chat.locator(".objective-link");
  const dialog = page.getByRole("dialog", { name: "Objectives" });
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  assert.equal(await trigger.count(), 0);
  assert.equal(await links.count(), 0);
  await theme("light");
  await page.evaluate(() => document.fonts.ready);
  await shot("off");
  list = { enabled: true, objectives: [item, objectiveList[0]] };
  await refresh();
  await page.getByRole("button", { name: "Objectives, waiting for you" }).waitFor();
  await links.last().waitFor();
  assert.deepEqual(await links.allTextContents(), [item.title, item.title]);
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await shot(`waiting-${mode}`);
    await trigger.click();
    await dialog.getByText(item.title).waitFor();
    await shot(`list-${mode}`);
    await dialog.getByText(item.title).click();
    await dialog.getByRole("button", { name: "Show in chat" }).waitFor();
    await shot(`detail-${mode}`);
    const back = async () =>
      name === "phone"
        ? page.evaluate(() => window.dispatchEvent(new Event("overseer-objectives-back")))
        : page.keyboard.press("Escape");
    if (name === "phone") assert(await page.evaluate(() => window.objectivesOpen));
    await back();
    await dialog.locator(".objectives__row").first().waitFor();
    await back();
    await dialog.waitFor({ state: "detached" });
    if (name === "phone") await page.waitForFunction(() => window.objectivesOpen === false);
  }
  await links.last().click();
  await dialog.getByRole("button", { name: "Show in chat" }).click();
  await dialog.waitFor({ state: "detached" });
  await chat.locator("[data-found]").getByText(question).waitFor();
  objective.waitingFor.eventId = "removed";
  await links.first().click();
  await dialog.getByRole("button", { name: "Show in chat" }).click();
  await dialog.getByText("This message is no longer in the conversation.").waitFor();
  await dialog.getByText(question).waitFor();
  await dialog.getByRole("button", { name: "Close objectives" }).click();
  await dialog.waitFor({ state: "detached" });
  // On another device a card can stand in for the message.
  const cards = cardLine(page);
  await cards.show([{ ...purchase(), objectives: asked.objectives }]);
  await page.locator(".owner-card .objective-link").click();
  await dialog.getByRole("heading", { name: item.title }).waitFor();
  await dialog.getByRole("button", { name: "Edit step: Check for the refund" }).click();
  const draft = dialog.locator("textarea");
  await draft.fill("Check with the bank");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await dialog.getByText(/changed in the meantime/).waitFor();
  assert.equal(await draft.inputValue(), "Check with the bank");
  await dialog.getByRole("button", { name: "Close objectives" }).click();
  await cards.show([]);

  if (name === "phone") {
    const ended = { ...objective, state: "done", waitingFor: undefined, result: objective.latest };
    const done = { ...objective.steps.at(-1), status: "done" };
    const long = {
      ...objective,
      steps: [
        ...objective.steps.slice(0, -1),
        done,
        ...["label-copy", "parcel-copy", "receipt"].map((id) =>
          Object.assign({}, done, { id, text: id }),
        ),
      ],
    };
    for (const [next, ending] of [
      [long, false],
      [{ ...objective, steps: [] }, false],
      [ended, false],
      [ended, true],
    ]) {
      current = next;
      await links.first().click();
      await dialog
        .getByRole("button", {
          name: ending ? "End" : "Edit step: Check for the refund",
          exact: true,
        })
        .click();
      await draft.fill("Keep these words");
      await dialog
        .getByRole("button", { name: ending ? "It is done" : "Save", exact: true })
        .click();
      await dialog.getByText(/changed in the meantime|can no longer be changed/).waitFor();
      const field = dialog.getByRole("textbox", {
        name: next === long ? "Step" : "Your unsaved text",
        exact: true,
      });
      assert.equal(await field.inputValue(), "Keep these words");
      assert.equal(await field.isEditable(), next === long);
      await dialog.getByRole("button", { name: "Close objectives" }).click();
      await dialog.waitFor({ state: "detached" });
    }
  }

  // The keyboard, a longer translated label and large Spanish content must fit even around the grip.
  item.title = "Devolver la lámpara de lectura";
  objective.title = item.title;
  objective.waitingFor.text = item.waitingFor.text =
    "La tienda ofrece un vale. ¿Prefieres que pida un reembolso?";
  item.latest = objective.latest.text = "La tienda recibió el paquete.";
  objective.goal = "Recuperar los 48 € de la lámpara.";
  await refresh();
  await chat.getByText(item.title).first().waitFor();
  await page.evaluate(() => {
    document.documentElement.lang = "es";
    document.documentElement.style.fontSize = "150%";
    document.querySelector(".objectives-trigger span").textContent = "Objetivos";
  });
  const original = page.viewportSize();
  for (const [layout, size] of [
    ["large", original],
    ["rotated", { width: original.height, height: original.width }],
  ]) {
    await resizeTo(page, size);
    const grip = page.locator(".chat-drawer__grip:visible");
    if (await grip.count()) {
      const box = await grip.boundingBox();
      assert((await trigger.boundingBox()).x > box.x + box.width);
    }
    await shot(`es-${layout}`);
    await trigger.focus();
    await page.keyboard.press("Enter");
    await dialog.getByText(item.title).waitFor();
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await shot(`es-${layout}-list`);
    await dialog.getByText(item.title).click();
    await dialog.getByRole("heading", { name: item.title }).waitFor();
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await shot(`es-${layout}-detail`);
    await dialog.getByRole("button", { name: "Close objectives" }).click();
    await dialog.waitFor({ state: "detached" });
  }
  list = { enabled: true, objectives: [] };
  await refresh();
  await trigger.waitFor({ state: "detached" });
  await links.first().waitFor({ state: "detached" });
  await shot("empty");

  // A spoken question is folded into a call. Open the transcript at that turn.
  const call = {
    callId: "return",
    legs: ["shop"],
    startedAt: new Date(daemon.clock).toISOString(),
    endedAt: new Date(daemon.clock + 120000).toISOString(),
    brief: { state: "ready", text: "A return" },
  };
  daemon.call(OWN, call);
  const spoken = daemon.add(
    OWN,
    "AssistantTurnFinal",
    { turnId: "choice", text: question },
    { eventId: "voice:shop:assistant:1", source: "openai", objectives: asked.objectives },
  );
  objective.waitingFor.eventId = spoken.eventId;
  list = { enabled: true, objectives: [item] };
  await page.reload();
  await chat.locator(".chat-call").waitFor();
  await links.last().click();
  await dialog.getByRole("button", { name: "Show in chat" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.locator(".chat-call-view [data-found]").getByText(question).waitFor();
  await shot("spoken-question");
}
