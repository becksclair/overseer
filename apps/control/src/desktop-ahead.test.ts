import { afterEach, expect, jest, test } from "bun:test";
import { readAhead } from "./desktop-ahead.ts";
import type { DesktopPreviewWindow } from "./desktop-preview.ts";
import type { SkyDesktopResult } from "./sky-desktop.ts";

afterEach(() => void jest.useRealTimers());

const look = { name: "desktop_observe", arguments: { pid: 1, window_id: 2 } };

function early() {
  jest.useFakeTimers();
  const capture = Promise.withResolvers<SkyDesktopResult>();
  const png = new Uint8Array([1, 2, 3]);
  const state = {
    speech: 0,
    front: { pid: 1, windowId: 2, appId: "com.example.Notes", observedAtMs: 0 } as
      | DesktopPreviewWindow
      | undefined,
  };
  const reads = readAhead(
    { tools: [], invoke: () => capture.promise, isLatest: () => true, dispose() {} },
    [look],
    {
      signal: new AbortController().signal,
      current: () => true,
      speechEpoch: () => state.speech,
      preview: () => state.front,
      claim: () => true,
      stop() {},
    },
  );
  return {
    png,
    state,
    reads,
    take: () => reads.take(look.name, look.arguments),
    arrive: () => capture.resolve({ kind: "observation", observation: { png } } as never),
  };
}
const erased = (png: Uint8Array) => png.every((byte) => byte === 0);

test("an early picture is handed over once, and not after three seconds", async () => {
  const soon = early();
  soon.arrive();
  jest.advanceTimersByTime(2_900);
  expect(await soon.take()).toMatchObject({ kind: "observation" });
  expect(await soon.take()).toBeUndefined();
  expect(erased(soon.png)).toBe(false);

  const late = early();
  late.arrive();
  jest.advanceTimersByTime(3_000);
  expect(await late.take()).toBeUndefined();
  expect(erased(late.png)).toBe(true);
});

test("a slow picture that is being waited for is used when it arrives", async () => {
  const { png, take, arrive } = early();
  const waiting = take();
  jest.advanceTimersByTime(3_300);
  arrive();
  expect(await waiting).toMatchObject({ kind: "observation" });
  expect(erased(png)).toBe(false);
});

test.each<[string, (state: ReturnType<typeof early>["state"]) => void]>([
  ["she speaks", (state) => void state.speech++],
  [
    "another window comes to the front",
    (state) => void (state.front = { ...state.front!, windowId: 3 }),
  ],
  ["no window is in front", (state) => void (state.front = undefined)],
])("a picture that arrives after %s is erased", async (_, change) => {
  const { png, state, take, arrive } = early();
  const waiting = take();
  change(state);
  arrive();
  expect(await waiting).toBeUndefined();
  expect(erased(png)).toBe(true);
});
