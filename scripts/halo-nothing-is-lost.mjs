// Opens the built phone and iPad client while its storage fails, its enrolment ends or its part of the
// conversation is deleted. What the owner wrote is never lost, sent twice or given to anybody else.
import assert from "node:assert/strict";
import { openHistory, OWN } from "./halo-one-conversation.mjs";
import { HANGS_MS } from "./halo-page.mjs";

const TABLE = ["```editable-table", "| Day | Plan |", "|---|---|", "| Mon | Ferry |", "```"].join(
  "\n",
);

export async function proveNothingIsLost(page, { served, name, picture, theme }) {
  const { daemon } = served;
  const chat = page.locator(".chat-timeline").first();
  const input = page.locator("#task-form textarea");
  const waiting = page.locator("#waiting-messages");
  const set = (values) => page.evaluate((next) => Object.assign(window.qaCall, next), values);
  const call = (method) => page.evaluate((what) => window.qaCall[what](), method);
  const legs = () => page.evaluate(() => window.qaCall.connects.map(({ sessionId }) => sessionId));
  const typed = (text) =>
    page.waitForFunction(
      (want) => document.querySelector("#task-form textarea").value === want,
      text,
    );
  const send = async (text) => {
    await input.fill(text);
    await input.press("Control+Enter");
  };
  /** How often the daemon began to work on it. */
  const worked = (text) =>
    Array.from(served.commands.values(), (command) => JSON.parse(command)).filter(
      ({ payload }) => payload.instruction === text,
    );
  const until = async (isDone, what) => {
    const hangsAt = Date.now() + HANGS_MS;
    while (!(await isDone())) {
      assert(Date.now() < hangsAt, what);
      await page.waitForTimeout(50);
    }
  };
  /** Writing fails until the page is loaded again. Reading and deleting single texts goes on. */
  const breakStorage = (...parts) =>
    page.evaluate((broken) => {
      if (broken.includes("database"))
        IDBObjectStore.prototype.put = function () {
          throw new DOMException("No copy", "DataCloneError");
        };
      if (broken.includes("removal"))
        IDBObjectStore.prototype.clear = function () {
          throw new DOMException("Read only", "ReadOnlyError");
        };
      if (broken.includes("texts"))
        Storage.prototype.setItem = () => {
          throw new DOMException("Full", "QuotaExceededError");
        };
    }, parts);
  const stored = () =>
    page.evaluate(
      (hangsMs) =>
        new Promise((resolve, reject) => {
          setTimeout(() => reject(new Error("The database does not answer")), hangsMs);
          const open = indexedDB.open("overseer-unsent", 1);
          open.addEventListener("error", () => reject(open.error));
          open.addEventListener("success", () => {
            const all = open.result.transaction("unsent").objectStore("unsent").getAll();
            all.addEventListener("error", () => reject(all.error));
            all.addEventListener("success", () => {
              open.result.close();
              resolve(all.result.map(({ text }) => text));
            });
          });
        }),
      HANGS_MS,
    );
  const isStored = (text) =>
    until(async () => (await stored()).includes(text), `${text} is stored`);
  await page.addInitScript(() => {
    if (localStorage.getItem("qa-offline")) window.qaCall.offline = true;
  });
  /** The app is closed and opened again. */
  const restart = async ({ offline = false } = {}) => {
    await page.evaluate((isOffline) => {
      // The storage works again.
      const frame = document.body.appendChild(document.createElement("iframe"));
      const { setItem } = frame.contentWindow.Storage.prototype;
      if (isOffline) setItem.call(localStorage, "qa-offline", "1");
      else localStorage.removeItem("qa-offline");
    }, offline);
    await page.reload();
    await page.waitForFunction(() => window.qaCall);
  };
  const online = async () => {
    await page.evaluate(() => localStorage.removeItem("qa-offline"));
    await set({ offline: false });
    await page.waitForFunction(() => window.qaCall.connects.length > 0);
  };
  const connected = () => page.waitForFunction(() => window.qaCall.connects.length > 0);

  await chat.getByText("Nine o'clock from Kennacraig").last().waitFor();
  await connected();

  // A full storage stops nothing.
  await breakStorage("texts");
  await send("Is the bar open?");
  await send("And the shop?");
  await until(() => worked("And the shop?").length === 1, "Both messages go");
  assert.equal(worked("Is the bar open?").length, 1);

  // The database takes nothing, the answer is lost, and the app is closed.
  await restart();
  await connected();
  await breakStorage("database");
  await set({ losesAnswers: true });
  await send("Reserve a table at eight");
  await input.fill("Something else");
  await until(() => worked("Reserve a table at eight").length === 1, "It arrived");
  await restart();
  await typed("Something else");
  await chat.getByText("Reserve a table at eight").waitFor();
  await waiting.getByText("Reserve a table at eight").waitFor({ state: "detached" });
  assert.equal(worked("Reserve a table at eight").length, 1);

  // No storage takes anything. The text is there again, and sending it again is the same message.
  await input.fill("Order the taxi");
  await breakStorage("database", "texts");
  await set({ losesAnswers: true });
  await input.press("Control+Enter");
  await until(() => worked("Order the taxi").length === 1, "It goes without storage");
  await restart();
  await typed("Order the taxi");
  await connected();
  await page.locator('#task-form button[type="submit"]').click();
  await typed("");
  await waiting.getByText("Order the taxi").waitFor({ state: "detached" });
  await page.waitForTimeout(500);
  assert.equal(worked("Order the taxi").length, 1);

  // The app is closed after the message was stored and before the draft was.
  await call("drop");
  await input.fill("Only once");
  await breakStorage("texts");
  await input.press("Control+Enter");
  await isStored("Only once");
  await page.evaluate(() => {
    // Nor can the draft be deleted.
    Storage.prototype.removeItem = () => {};
  });
  const left = await page.evaluate(() => ({ ...localStorage }));
  await page.addInitScript((texts) => {
    if (sessionStorage.getItem("qa-left")) return;
    sessionStorage.setItem("qa-left", "1");
    for (const [key, value] of Object.entries(texts)) localStorage.setItem(key, value);
  }, left);
  await restart({ offline: true });
  await waiting.getByText("Only once").waitFor();
  await typed("");

  // It is cancelled while the database fails, and stays cancelled.
  await breakStorage("database", "removal");
  await waiting.getByRole("button", { name: "Cancel" }).click();
  await waiting.getByText("Only once").waitFor({ state: "detached" });
  await restart({ offline: true });
  await online();
  await page.waitForTimeout(700);
  assert.equal(worked("Only once").length, 0);
  assert.equal(await waiting.getByText("Only once").count(), 0);

  // A table is edited while the conversation is read again.
  // Nothing else is going on.
  for (const command of served.commands.values())
    await page.evaluate(
      (taskId) => window.qaCall.event("TaskCompleted", {}, { taskId }),
      JSON.parse(command).taskId,
    );
  daemon.device({ sessionId: OWN, kind: "phone", name: "Pixel" });
  await page.evaluate(
    (text) => window.qaCall.event("AssistantTurnFinal", { turnId: "plan", text }, { taskId: "p" }),
    TABLE,
  );
  const cell = chat.getByLabel("Row 1, Column 2");
  await cell.fill("Bus");
  const pages = () => daemon.requests.filter((request) => request.startsWith("page")).length;
  const earlier = pages();
  daemon.delete("nobody");
  await until(() => pages() > earlier, "It is read again");
  await page.waitForTimeout(400);
  assert.equal(await cell.inputValue(), "Bus");
  assert(await cell.evaluate((element) => element === document.activeElement));

  // It is sent, nobody hears that it arrived, and its part of the conversation is deleted.
  await set({ losesAnswers: true });
  await chat.getByRole("button", { name: "Submit to Kate" }).click();
  await until(
    () => Array.from(served.commands.values()).some((command) => command.includes("Bus")),
    "The table arrived",
  );
  await call("drop");
  await set({ goneLeg: OWN, losesAnswers: false, offline: false });
  daemon.leg = { sessionId: "after" };
  daemon.delete(OWN);
  await call("refuseConnection");
  await page.waitForFunction(() =>
    document.querySelector("#task-form textarea").value.includes("| Mon | Bus |"),
  );
  await page.getByText("Your version of the table is in the message box.").waitFor();
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture(`${name}-lost-table-${mode}`);
  }
  await page.locator("#dismiss-result").click();
  await input.fill("");
  // Asking about it did not move the conversation.
  await until(async () => (await legs()).at(-1) === "after", "The next leg goes on");
  await send("Which leg is this?");
  await until(() => worked("Which leg is this?").length === 1, "It goes");
  assert.equal(worked("Which leg is this?")[0].sessionId, "after");

  // Another device chose another persona, so the next message goes to another leg, with its file.
  daemon.leg = { sessionId: "other-persona" };
  const pick = async () => {
    const picking = page.waitForEvent("filechooser");
    await page.locator("#open-files").evaluate((button) => button.click());
    const file = { name: "map.txt", mimeType: "text/plain", buffer: Buffer.from("Pier 2") };
    await (await picking).setFiles(file);
    await page.locator("#picked-files").getByText("map.txt ×").last().waitFor();
  };
  await pick();
  await send("Who are you now?");
  await until(() => worked("Who are you now?").length === 1, "It goes");
  const [asked] = worked("Who are you now?");
  assert.equal(asked.sessionId, "other-persona");
  assert.deepEqual(asked.payload.attachmentIds, ["upload-map.txt"]);

  /** Answers of this kind take until `release` is called. */
  const holdRead = (wanted) =>
    page.evaluate((what) => {
      const qa = window.qaCall;
      const held = [];
      qa.slowRead = (kind, { limit } = {}) =>
        (kind === "page" ? `page ${limit}` : kind) === what &&
        new Promise((resolve) => held.push(resolve));
      qa.isReading = () => held.length > 0;
      qa.release = () => {
        qa.slowRead = undefined;
        for (const go of held) go();
      };
    }, wanted);
  const isReading = () => page.waitForFunction(() => window.qaCall.isReading());
  const uploads = () => page.evaluate(() => window.qaCall.uploads);

  // What the chat missed takes long to come. The message goes to the right leg all the same.
  daemon.leg = { sessionId: "third-persona" };
  await holdRead("updates");
  await pick();
  await send("Do you know the pier?");
  await until(() => worked("Do you know the pier?").length === 1, "It goes");
  assert.equal(worked("Do you know the pier?")[0].sessionId, "third-persona");
  assert.equal((await uploads()).at(-1).sessionId, "third-persona");
  await call("release");

  // The conversation moves on while the file is read from the device, before anything is uploaded.
  await page.evaluate(() => {
    const { readAsDataURL } = FileReader.prototype;
    FileReader.prototype.readAsDataURL = function (file) {
      FileReader.prototype.readAsDataURL = readAsDataURL;
      window.qaCall.readFile = () => readAsDataURL.call(this, file);
    };
  });
  await pick();
  await send("Is this the new pier?");
  await page.waitForFunction(() => window.qaCall.readFile);
  const sentBefore = (await uploads()).length;
  daemon.leg = { sessionId: "fourth-persona" };
  const readBefore = pages();
  daemon.delete("nobody");
  await until(() => pages() > readBefore, "It is read again");
  await page.waitForTimeout(300);
  await call("readFile");
  await until(() => worked("Is this the new pier?").length === 1, "It goes");
  assert.equal(worked("Is this the new pier?")[0].sessionId, "fourth-persona");
  assert.deepEqual(
    (await uploads()).slice(sentBefore).map(({ sessionId }) => sessionId),
    ["fourth-persona"],
  );

  // The conversation moves on while a message waits for the receipt of a Stop.
  await page.locator("#cancel").click();
  const stop = () =>
    page.evaluate(() => window.qaCall.sent.findLast(({ type }) => type === "TaskCancel"));
  await until(async () => (await stop()) !== undefined, "Stop is sent");
  await send("Is there a later boat?");
  await isStored("Is there a later boat?");
  await page.waitForTimeout(300);
  daemon.leg = { sessionId: "third-persona-again" };
  const read = pages();
  daemon.delete("nobody");
  await until(() => pages() > read, "It is read again");
  await page.waitForTimeout(300);
  assert.equal(worked("Is there a later boat?").length, 0);
  const { commandId } = await stop();
  await page.evaluate(
    (id) => window.qaCall.receive({ type: "command", commandId: id, duplicate: false }),
    commandId,
  );
  await until(() => worked("Is there a later boat?").length === 1, "It goes after the Stop");
  assert.equal(worked("Is there a later boat?")[0].sessionId, "third-persona-again");

  // An earlier part is reset while a message still waits to hear where it belongs.
  const before = (await uploads()).length;
  await holdRead("page 1");
  await pick();
  await send("And the tickets?");
  await isReading();
  await openHistory(page);
  await page.evaluate(() => {
    window.qaCall.goneLeg = undefined;
    window.qaCall.holdReset = new Promise((resolve) => (window.qaCall.finishReset = resolve));
  });
  await page.locator('[data-opens^="reset-"]').first().click();
  await page.getByRole("button", { name: "Reset", exact: true }).last().click();
  await page.waitForFunction(() => window.qaCall.connects.at(-1).visit);
  await call("release");
  await page.waitForTimeout(700);
  assert.equal((await uploads()).length, before);
  assert.equal(worked("And the tickets?").length, 0);
  await call("finishReset");
  await until(() => worked("And the tickets?").length === 1, "It goes after the visit");
  assert.equal(worked("And the tickets?")[0].sessionId, "third-persona-again");
  assert.equal((await uploads()).at(-1).sessionId, "third-persona-again");
  await page
    .getByRole("button", { name: /^(?:Back|Call)$/ })
    .first()
    .click();
  if (!(await input.isVisible())) await page.locator("#chat-drawer-toggle").click();

  // A message with a file is stored and waits for the connection, also in a private window of
  // WebKit, which cannot store a `File`.
  await call("drop");
  await pick();
  await send("Here is the map");
  await waiting.getByText("Here is the map").waitFor();
  await isStored("Here is the map");
  await call("restore");
  await until(() => worked("Here is the map").length === 1, "It goes with its file");
  assert.deepEqual(worked("Here is the map")[0].payload.attachmentIds, ["upload-map.txt"]);
  await call("drop");
  await send("And the timetable");
  await isStored("And the timetable");
  await call("restore");
  await until(() => worked("And the timetable").length === 1, "It goes");

  // Seven messages, each with as many files as are allowed, are more than a browser stores at once.
  const heavy = Array.from({ length: 7 }, (_, at) => `Film ${at + 1}`);
  await call("drop");
  for (const text of heavy) {
    await page.evaluate((film) => {
      const picked = new DataTransfer();
      for (const part of ["a", "b"])
        picked.items.add(new File([new Uint8Array(10 * 1024 * 1024)], `${film}${part}.mp4`));
      const field = document.querySelector("#chat-files");
      // The app takes files only after its own button.
      field.click = () => {};
      document.querySelector("#open-files").click();
      field.files = picked.files;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }, text);
    await page.locator("#picked-files").getByText(`${text}b.mp4 ×`).waitFor();
    await send(text);
    await isStored(text);
  }
  await restart({ offline: true });
  await waiting.getByText("Film 7").waitFor();
  assert.deepEqual(await stored(), heavy);
  await online();
  await until(() => worked("Film 7").length === 1, "All of them go");
  const films = Array.from(
    served.commands.values(),
    (command) => JSON.parse(command).payload,
  ).filter(({ instruction }) => heavy.includes(instruction));
  assert.deepEqual(
    films.map(({ instruction }) => instruction),
    heavy,
  );
  for (const { instruction, attachmentIds } of films)
    assert.deepEqual(attachmentIds, [`upload-${instruction}a.mp4`, `upload-${instruction}b.mp4`]);

  // A message whose files cannot be stored says so while it waits, and still goes with them.
  // What was stored before that stays.
  await call("drop");
  await send("Stored in time");
  await isStored("Stored in time");
  await breakStorage("database");
  await pick();
  await send("Only as long as the app is open");
  await waiting.getByText("Its files could not be stored.").waitFor();
  assert.deepEqual(await stored(), ["Stored in time"]);
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture(`${name}-unstored-file-${mode}`);
  }
  await call("restore");
  await until(() => worked("Only as long as the app is open").length === 1, "It goes");
  assert.deepEqual(worked("Only as long as the app is open")[0].payload.attachmentIds, [
    "upload-map.txt",
  ]);

  // Files that were not sent do not survive closing the app, and nothing goes without them unnoticed.
  // Two of them have the same name.
  await call("drop");
  await pick();
  await pick();
  await input.fill("Is this the right pier?");
  await restart({ offline: true });
  await typed("Is this the right pier?");
  const missing = page.locator("#picked-files").getByText("map.txt is missing");
  await missing.last().waitFor();
  assert.equal(await missing.count(), 2);
  await online();
  const submit = page.locator('#task-form button[type="submit"]');
  await submit.click();
  const refused = page.getByText("did not survive closing the app.");
  await refused.waitFor();
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(500);
    await picture(`${name}-missing-file-${mode}`);
  }
  assert.equal(worked("Is this the right pier?").length, 0);
  await page.locator("#dismiss-result").click();
  await pick();
  assert.equal(await missing.count(), 1);
  await submit.click();
  await refused.waitFor();
  assert.equal(worked("Is this the right pier?").length, 0);
  await page.locator("#dismiss-result").click();
  await page.getByRole("button", { name: "Go on without map.txt" }).click();
  assert.equal(await missing.count(), 0);
  await submit.click();
  await until(() => worked("Is this the right pier?").length === 1, "It goes with its file");
  assert.deepEqual(worked("Is this the right pier?")[0].payload.attachmentIds, ["upload-map.txt"]);

  // The connection breaks for a moment during a call. The chat is back while the call goes on.
  const toggle = page.locator("#voice-toggle");
  await toggle.evaluate((button) => button.click());
  await toggle.filter({ hasText: "End voice" }).waitFor({ state: "attached" });
  await call("drop");
  await page.waitForTimeout(300);
  daemon.ask("mac", "Said during the break", "And answered during the break.");
  await call("restore");
  await until(
    async () => (await chat.getByText("And answered during the break.").count()) > 0,
    "The break is caught up",
  );
  daemon.ask("mac", "Said after the break", "And answered after the break.");
  await until(
    async () => (await chat.getByText("And answered after the break.").count()) > 0,
    "New messages arrive during the call",
  );
  assert.equal(await page.locator("#connection").textContent(), "Connected");
  assert.match(await toggle.textContent(), /End voice/u);
  await toggle.evaluate((button) => button.click());
  await toggle.filter({ hasText: "Start voice" }).waitFor({ state: "attached" });

  // The daemon refuses every position. The chat stays, and is not read over and over.
  await set({ refusesUpdates: true });
  const reads = pages();
  await call("background");
  await call("foreground");
  await page.waitForTimeout(2_500);
  assert(pages() - reads < 8, `It is read less and less: ${pages() - reads}`);
  assert((await chat.getByText("And answered after the break.").count()) > 0);
  await set({ refusesUpdates: false });

  if (!(await input.isVisible())) await page.locator("#chat-drawer-toggle").click();

  // The enrolment ends while no storage takes anything. Nothing of it goes to the next one.
  const scan = page.locator("#scan");
  await call("drop");
  await send("Private and waiting");
  await isStored("Private and waiting");
  await input.fill("Private and typed");
  await breakStorage("database", "texts");
  await call("revoke");
  await scan.waitFor();
  // Android starts the page again, and with it goes what it said.
  if (name !== "phone") await page.getByText("was removed from Overseer").waitFor();
  assert(await page.evaluate(() => localStorage.getItem("qa-unenrolled") === "1"), "Unenrolled");
  await set({ offline: false });
  await scan.click();
  await chat.getByText("And answered after the break.").last().waitFor();
  assert.equal(await input.inputValue(), "");
  await restart();
  await connected();
  await page.waitForTimeout(700);
  assert.equal(await input.inputValue(), "");
  assert.equal(await waiting.getByText("Private").count(), 0);
  assert.equal(worked("Private and waiting").length, 0);

  // The page of an Android phone starts again when an enrolment ends, so nothing of it goes on.
  if (name === "phone") return;

  // A request of the last enrolment is refused after the next one began, which stays.
  await page.evaluate(() => {
    window.qaCall.holdRead = new Promise((resolve) => (window.qaCall.refuseRead = resolve));
    window.qaCall.background();
    window.qaCall.foreground();
  });
  await page.waitForFunction(() => window.qaCall.holdRead === undefined);
  await call("revoke");
  await scan.waitFor();
  await scan.click();
  await chat.getByText("And answered after the break.").last().waitFor();
  await input.fill("Of the new one");
  await call("refuseRead");
  await page.waitForTimeout(500);
  assert.equal(await input.inputValue(), "Of the new one");
  assert(!(await scan.isVisible()), "The device stays enrolled");

  // The enrolment ends during a Reset, or while its connection is taken down. What is left of that
  // does not touch the connection of the next enrolment.
  for (const held of ["holdReset", "holdDisconnect"]) {
    await connected();
    await openHistory(page);
    await page.evaluate((what) => {
      window.qaCall[what] = new Promise((resolve) => (window.qaCall.goOn = resolve));
    }, held);
    await page.locator('[data-opens^="reset-"]').first().click();
    const ended = await page.evaluate(() => window.qaCall.disconnects.length);
    await page.getByRole("button", { name: "Reset", exact: true }).last().click();
    await page.waitForFunction(
      ([what, count]) =>
        what === "holdReset"
          ? window.qaCall.sent.at(-1)?.type === "SessionReset"
          : window.qaCall.disconnects.length > count,
      [held, ended],
    );
    await call("revoke");
    await scan.waitFor();
    await scan.click();
    await chat.getByText("And answered after the break.").last().waitFor({ state: "attached" });
    await page.waitForFunction(() => !window.qaCall.connects.at(-1).visit);
    await page.waitForTimeout(300);
    await call("goOn");
    await page.waitForTimeout(300);
    const text = `After ${held}`;
    if (!(await input.isVisible())) await page.locator("#chat-drawer-toggle").click();
    await send(text);
    await until(() => worked(text).length === 1, "It goes over the connection of this enrolment");
    const [device, disconnects] = await page.evaluate(() => [
      localStorage.getItem("qa-device"),
      window.qaCall.disconnects,
    ]);
    assert(!disconnects.includes(device), "Its connection stays");
  }
}

export async function provePhotoUploads(page, { served }) {
  await page.waitForFunction(() => window.qaCall.connects.length > 0);
  const input = page.locator("#task-form textarea");
  const caption = "Which beach is this?";
  const preview = page.getByRole("button", { name: "Remove coast.jpg" }).locator("img");
  const status = page.locator("#upload-status");
  await input.fill(caption);
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    const picture = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg"));
    const files = new DataTransfer();
    files.items.add(new File([picture], "coast.jpg", { type: "image/jpeg" }));
    const field = document.querySelector("#chat-photos");
    document.querySelector("#open-photos").click();
    field.files = files.files;
    field.dispatchEvent(new Event("change"));
    window.qaCall.holdUpload = Promise.withResolvers();
  });
  await preview.waitFor();
  await input.press("Control+Enter");
  await status.getByText("Uploading coast.jpg…").waitFor();
  await page.waitForFunction(() => window.qaCall.uploads.length === 1);
  await page.evaluate(() => window.qaCall.holdUpload.reject({ code: "UPLOAD_TIMEOUT" }));
  await page.getByText(/coast.jpg was not sent.*timed out/).waitFor();
  assert.equal(await input.inputValue(), caption);
  await preview.waitFor();
  assert.equal(served.commands.size, 0);
  await page.evaluate(() => {
    window.qaCall.holdUpload = Promise.withResolvers();
  });
  await input.press("Control+Enter");
  await page.waitForFunction(() => window.qaCall.uploads.length === 2);
  await page.evaluate(() => {
    const qa = window.qaCall;
    qa.drop();
    qa.restore();
    qa.holdUpload.reject({ code: "HTTP_400" });
    delete qa.holdUpload;
  });
  await page.locator("#conversation").getByText(caption, { exact: true }).waitFor();
  const epochs = await page.evaluate(() =>
    window.qaCall.uploads.map((upload) => upload.connectionEpoch),
  );
  assert.equal(epochs.length, 3);
  assert.equal(epochs[0], epochs[1]);
  assert.ok(epochs[2] > epochs[1]);
  assert.equal(served.commands.size, 1);
  const [submitted] = served.commands.values();
  assert.deepEqual(JSON.parse(submitted).payload, {
    instruction: caption,
    attachmentIds: ["upload-coast.jpg"],
  });
}
