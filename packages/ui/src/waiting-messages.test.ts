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
    const film = { taskId: "film", title: "Watch this" };
    render([{ ...film, progress: "10%" }]);
    const button = labels.at(-1);
    expect(labels.at(-3)?.textContent).toBe("10%");
    render([{ ...film, progress: "30%" }]);
    expect(labels.at(-3)?.textContent).toBe("30%");
    expect(labels.at(-1)).toBe(button);
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
    if (language) Object.defineProperty(navigator, "language", language);
    else Reflect.deleteProperty(navigator, "language");
  }
});
