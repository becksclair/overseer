import { type OperatorDriverSetting, operatorDriverSettingSchema } from "@overseer/protocol";

/** The select's value for no override; the shared select treats an empty value as unselected. */
export const ENVIRONMENT_DRIVER = "environment";
function driverLabel(driver: OperatorDriverSetting["effective"], setting: OperatorDriverSetting) {
  if (driver === "t3") return "T3 Code";
  if (!setting.brain_credentials_configured) return "Brain · no credential configured";
  return setting.brain_provider === "fireworks" ? "Brain · Fireworks" : "Brain";
}

type ControlResponse =
  | { available: true; body: unknown }
  | { available: false; reason: string; code?: string };
export type DriverChoice = { value: string; label: string; disabled: boolean };
export type DriverView = { choices: DriverChoice[]; selected: string };

export function driverView(setting: OperatorDriverSetting): DriverView {
  const configured = setting.brain_credentials_configured;
  return {
    choices: [
      {
        value: ENVIRONMENT_DRIVER,
        label: `Environment (${driverLabel(setting.environment, setting)})`,
        disabled: false,
      },
      { value: "t3", label: driverLabel("t3", setting), disabled: false },
      // The daemon refuses the brain without a credential; a saved choice still shows as selected.
      {
        value: "brain",
        label: driverLabel("brain", setting),
        disabled: !configured,
      },
    ],
    selected: setting.override ?? ENVIRONMENT_DRIVER,
  };
}

/** Loads and saves the driver setting, keeping the revision the next save must match. */
export function operatorDriverForm(io: {
  get(): Promise<ControlResponse>;
  put(body: unknown): Promise<ControlResponse>;
  render(view: DriverView): void;
  note(text: string): void;
}) {
  let revision: number | undefined;
  const show = (body: unknown) => {
    const setting = operatorDriverSettingSchema.parse(body);
    revision = setting.revision;
    io.render(driverView(setting));
    return setting;
  };
  async function load() {
    const result = await io.get();
    if (!result.available) throw new Error(result.reason);
    show(result.body);
  }
  async function save(value: string) {
    if (revision === undefined) return;
    io.note("Saving…");
    const result = await io.put({
      expectedRevision: revision,
      driver: value === ENVIRONMENT_DRIVER ? null : value,
    });
    if (result.available) {
      const current = show(result.body);
      io.note(`Saved · new sessions and Reset use ${driverLabel(current.effective, current)}`);
      return;
    }
    if (result.code !== "revision_conflict") {
      io.note(result.reason);
      return;
    }
    // Another client saved first: show its choice to review, never resending this one.
    await load();
    io.note("Changed elsewhere; review the current choice and save again");
  }
  return { load, save };
}
