/** The defaults for an app from before typed chat had its own choice, which refuses what it cannot hold. */
import { expect, test } from "bun:test";
import {
  DEFAULT_VOICE_SETTINGS,
  type DefaultSettingsRecord,
  defaultSettingsRecordSchema,
  type OperatorSettings,
  withBrainChoice,
  withBrainEffort,
  withChatChoice,
  withOperatorOption,
} from "@overseer/protocol";
import { createControlService } from "./service.ts";
import { t3Ledger } from "./test-support.ts";

/** What the apps up to v17.24.1 accept: they refuse settings with more options than this. */
const read = (body: unknown) => {
  const record = defaultSettingsRecordSchema.parse(body);
  expect(record.settings.operator.options.length).toBeLessThanOrEqual(16);
  return record;
};
const asObject = ({ options }: OperatorSettings) =>
  Object.fromEntries(options.map(({ id, value }) => [id, value]));

const pickBrain8 = (operator: OperatorSettings) =>
  withOperatorOption(withBrainChoice(operator, "brain-8", "standard"), "reasoningEffort", "medium");

/** A daemon whose settings remember `brains` Brain models and three of the chat. */
async function daemonWith(brains: number) {
  const ledger = t3Ledger();
  const service = createControlService({ ledger });
  let operator: OperatorSettings = DEFAULT_VOICE_SETTINGS.operator;
  for (let index = 1; index <= brains; index++) {
    operator = withBrainChoice(operator, `brain-${index}`, "priority");
    operator = withBrainEffort(operator, `brain-${index}`, "high");
  }
  for (const model of ["sonnet", "opus", "sol"]) operator = withChatChoice(operator, model, "high");
  ledger.updateDefaultSettings(1, { ...DEFAULT_VOICE_SETTINGS, operator });

  const ask = (flag: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${service.port}/v1/settings/defaults${flag}`, init);
  return {
    saved: () => asObject(ledger.defaultSettings().settings.operator),
    all: async (): Promise<DefaultSettingsRecord> => (await ask("?chatChoices=1")).json(),
    get: async () => read(await (await ask("")).json()),
    patch: (
      { revision, settings }: DefaultSettingsRecord,
      change: (operator: OperatorSettings) => OperatorSettings,
    ) =>
      ask("", {
        method: "PATCH",
        body: JSON.stringify({
          expectedRevision: revision,
          settings: { ...settings, operator: change(settings.operator) },
        }),
      }),
    async [Symbol.asyncDispose]() {
      await service.close();
      ledger.close();
    },
  };
}

test("leaves out what the chat has, and keeps it when that app saves", async () => {
  await using at = await daemonWith(6);
  const before = at.saved();
  expect(Object.keys(before)).toHaveLength(19);
  expect(asObject((await at.all()).settings.operator)).toEqual(before);

  const shown = await at.get();
  expect(asObject(shown.settings.operator)).toEqual(
    Object.fromEntries(Object.entries(before).filter(([id]) => !id.startsWith("chat"))),
  );

  const response = await at.patch(shown, (operator) =>
    withBrainEffort(withBrainChoice(operator, "brain-2", "standard"), "brain-1", "low"),
  );
  expect(response.status).toBe(200);
  const answer = read(await response.json());
  expect(asObject(answer.settings.operator)).not.toHaveProperty("chatModel");
  expect(at.saved()).toEqual({
    ...before,
    brainModel: "brain-2",
    "brainSpeed:brain-2": "standard",
    "brainEffort:brain-1": "low",
  });
});

test("shows as much of the Brain's models as fits, the one in use for certain", async () => {
  await using at = await daemonWith(9);
  const before = at.saved();
  const shown = await at.get();
  const options = asObject(shown.settings.operator);
  expect(Object.keys(options)).toHaveLength(16);
  expect(options).toMatchObject({
    reasoningEffort: "low",
    serviceTier: "priority",
    brainModel: "brain-9",
    "brainSpeed:brain-9": "priority",
    "brainEffort:brain-9": "high",
  });
  expect(before).toMatchObject(options);

  // It picks a model that it was shown nothing of, and its own choice counts.
  const response = await at.patch(shown, pickBrain8);
  expect(response.status).toBe(200);
  read(await response.json());
  expect(at.saved()).toEqual({
    ...before,
    reasoningEffort: "medium",
    brainModel: "brain-8",
    "brainSpeed:brain-8": "standard",
  });

  // Another device was faster: what is saved now comes in the same form.
  const late = await at.patch(shown, pickBrain8);
  expect(late.status).toBe(409);
  read((await late.json()).current);
});

test("removes only what that app was shown", async () => {
  await using at = await daemonWith(1);
  const { "brainEffort:brain-1": _, ...rest } = at.saved();
  const response = await at.patch(await at.get(), (operator) => ({
    ...operator,
    options: operator.options.filter(({ id }) => id !== "brainEffort:brain-1"),
  }));
  expect(response.status).toBe(200);
  expect(at.saved()).toEqual(rest);
});
