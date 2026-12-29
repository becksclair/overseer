import { afterEach, expect, mock, test } from "bun:test";

const { argv, platform } = process;
afterEach(() => {
  process.argv = argv;
  Object.defineProperty(process, "platform", { value: platform });
});

/** The app's own side as a window with these start arguments gets it. */
async function preloaded(...args: string[]) {
  let overseer: Window["overseer"] | undefined;
  const answers: object[] = [];
  mock.module("electron", () => ({
    contextBridge: {
      exposeInMainWorld: (_name: string, api: Window["overseer"]) => (overseer = api),
    },
    ipcRenderer: { invoke: async () => answers.shift(), on() {}, send() {} },
  }));
  process.argv = [...argv, ...args];
  await import(`./preload.ts?${crypto.randomUUID()}`);
  return { overseer: overseer!, answers };
}

test("a new connection says again whether the daemon runs on this computer", async () => {
  const { overseer, answers } = await preloaded();
  const { control, isDaemonHere } = overseer;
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

test.each([
  ["linux", "a service", true],
  ["linux", "the app's own daemon", true],
  ["darwin", "a service", false],
  ["darwin", "the app's own daemon", true],
])("on %s a look at a window is offered with %s: %p", async (system, daemon, isOffered) => {
  const { overseer } = await preloaded(
    "--overseer-local-desktop",
    ...(daemon === "a service" ? [] : ["--overseer-local-commands"]),
  );
  Object.defineProperty(process, "platform", { value: system });
  expect(overseer.isDaemonHere()).toBe(true);
  expect(overseer.windows.canLook()).toBe(isOffered);
});
