import { expect, test } from "bun:test";
import { createWaitingMessages } from "./waiting-messages.ts";

test("the warning names missing files in the same language as the waiting row", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const language = Object.getOwnPropertyDescriptor(navigator, "language");
  const labels: HTMLElement[] = [];
  const document = {
    createElement: () => ({
      setAttribute() {},
      addEventListener() {},
      append(...items: HTMLElement[]) {
        labels.push(...items);
      },
    }),
  };
  try {
    Object.defineProperty(globalThis, "document", { value: document, configurable: true });
    Object.defineProperty(navigator, "language", { value: "es-ES", configurable: true });
    const list = { replaceChildren() {} } as unknown as HTMLElement;
    const render = createWaitingMessages(list, async () => {});
    render([{ taskId: "1", title: "Check", isLosingFiles: true, unstoredFiles: ["map.txt"] }]);
    expect(labels.map((item) => item.textContent)).toEqual([
      "Waiting",
      "Check",
      "Cancel",
      "Could not store map.txt. Keep the app open until it is sent.",
    ]);
    const name = "Summer-".repeat(30) + "trip.mp4";
    const film = { taskId: "film", title: "Watch this", uploading: name };
    render([{ ...film, progress: "10%" }]);
    const button = labels.at(-1);
    expect(labels.slice(-4).map((item) => item.textContent)).toEqual([
      "Watch this",
      "Uploading 10%",
      name,
      "Cancel",
    ]);
    expect(labels.at(-2)?.title).toBe(name);
    render([{ ...film, progress: "30%" }]);
    expect(labels.at(-3)?.textContent).toBe("Uploading 30%");
    expect(labels.at(-1)).toBe(button);
    render([{ ...film, uploading: "next.mp4", progress: "5%" }]);
    expect(labels.at(-2)?.textContent).toBe("next.mp4");
    render([{ ...film, title: name, progress: "45%" }]);
    expect(labels.slice(-3).map((item) => item.textContent)).toEqual([
      "Uploading 45%",
      name,
      "Cancel",
    ]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
    if (language) Object.defineProperty(navigator, "language", language);
    else Reflect.deleteProperty(navigator, "language");
  }
});
