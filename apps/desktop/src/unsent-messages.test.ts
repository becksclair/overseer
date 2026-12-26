import { expect, test } from "bun:test";
import { newMessageIds, type UnsentMessage, type UnsentStore } from "@overseer/ui/outbox";
import { unsentForEach } from "./unsent-messages.ts";

const HOME = "ws://127.0.0.1:8787/v1/control";
const CABIN = "wss://cabin.example/v1/control";
const message = (text: string): UnsentMessage => ({ ...newMessageIds(), text, files: [] });

/** Like the storage of a device: saving for one owner removes what all others have. */
function deviceStore(): UnsentStore {
  let saved: { owner: string; messages: readonly UnsentMessage[] } | undefined;
  return {
    load: async (owner) => (saved?.owner === owner ? Array.from(saved.messages) : []),
    save: async (owner, messages) => void (saved = { owner, messages }),
    clear: async () => void (saved = undefined),
  };
}

test("what waits for one Overseer is still there after another one was used", async () => {
  const device = deviceStore();
  const texts = async (overseer: string) =>
    (await unsentForEach(device).load(overseer)).map(({ text }) => text);
  const save = async (overseer: string, messages: UnsentMessage[]) => {
    const store = unsentForEach(device);
    await store.load(overseer);
    await store.save(overseer, messages);
  };
  await save(HOME, [message("Feed the cat"), message("Water the plants")]);
  await save(CABIN, []);
  await save(CABIN, [message("Heat the sauna")]);
  expect(await texts(HOME)).toEqual(["Feed the cat", "Water the plants"]);
  expect(await texts(CABIN)).toEqual(["Heat the sauna"]);
  await save(HOME, []);
  expect(await texts(HOME)).toEqual([]);
  expect(await texts(CABIN)).toEqual(["Heat the sauna"]);

  await save(HOME, [message("Feed the cat")]);
  const cabin = unsentForEach(device);
  await cabin.load(CABIN);
  await cabin.clear();
  expect(await texts(HOME)).toEqual(["Feed the cat"]);
  expect(await texts(CABIN)).toEqual([]);
});

test("nothing is written over what could not be read", async () => {
  const device = deviceStore();
  const first = unsentForEach(device);
  await first.load(HOME);
  await first.save(HOME, [message("Feed the cat")]);
  await expect(unsentForEach(device).save(CABIN, [])).rejects.toThrow("not read");
  await expect(unsentForEach(device).clear()).rejects.toThrow("not read");
  expect(await unsentForEach(device).load(HOME)).toHaveLength(1);
});

test("the outbox learns which files the device could not read", async () => {
  const device = deviceStore();
  const waiting = message("Check the tide");
  const missing = new Map([[waiting.taskId, ["tide.txt"]]]);
  device.save = async () => missing;
  const store = unsentForEach(device);
  await store.load(HOME);
  expect(await store.save(HOME, [waiting])).toEqual(missing);
});
