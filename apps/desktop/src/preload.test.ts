import { expect, mock, test } from "bun:test";

test("a new connection says again whether the daemon runs on this computer", async () => {
  let overseer: Window["overseer"] | undefined;
  const answers: object[] = [];
  mock.module("electron", () => ({
    contextBridge: {
      exposeInMainWorld: (_name: string, api: Window["overseer"]) => (overseer = api),
    },
    ipcRenderer: { invoke: async () => answers.shift(), on() {}, send() {} },
  }));
  await import("./preload.ts");
  const { control, isDaemonHere } = overseer!;
  const connect = async (answer: object) => {
    answers.push(answer);
    expect(await control.connect({} as never)).toMatchObject(answer);
    return isDaemonHere();
  };

  expect(isDaemonHere()).toBe(false);
  // The service started after the window.
  expect(await connect({ available: true, isDaemonHere: true })).toBe(true);
  expect(await connect({ available: false, reason: "timed out" })).toBe(true);
  // The app was pointed at another computer.
  expect(await connect({ available: true, isDaemonHere: false })).toBe(false);
});
