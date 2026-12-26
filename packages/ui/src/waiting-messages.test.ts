import { expect, test } from "bun:test";
import { createWaitingMessages } from "./waiting-messages.ts";

test("the warning names missing files in the same language as the waiting row", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const language = Object.getOwnPropertyDescriptor(navigator, "language");
  const labels: string[] = [];
  const document = {
    createElement: () => ({
      setAttribute() {},
      addEventListener() {},
      append(...items: HTMLElement[]) {
        labels.push(...items.map((item) => item.textContent ?? ""));
      },
    }),
  };
  try {
    Object.defineProperty(globalThis, "document", { value: document, configurable: true });
    Object.defineProperty(navigator, "language", { value: "es-ES", configurable: true });
    const list = { replaceChildren() {} } as unknown as HTMLElement;
    const render = createWaitingMessages(list, async () => {});
    render([{ taskId: "1", title: "Check", isLosingFiles: true, unstoredFiles: ["map.txt"] }]);
    expect(labels).toEqual([
      "Waiting",
      "Check",
      "Cancel",
      "Could not store map.txt. Keep the app open until it is sent.",
    ]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
    if (language) Object.defineProperty(navigator, "language", language);
    else Reflect.deleteProperty(navigator, "language");
  }
});
