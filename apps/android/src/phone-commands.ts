/** How far this phone is with running commands in Termux. */
export type PhoneCommandsStatus = {
  state: "noTermux" | "otherTermux" | "noPermission" | "externalApps" | "noAnswer" | "ready";
  /** Whether Termux:API is installed. */
  api: boolean;
};

const STATES: Record<PhoneCommandsStatus["state"], [now: string, help: string]> = {
  noTermux: [
    "not installed",
    "With Termux, your assistant can run scripts on this phone, for example to shrink a large video or check the Wi-Fi. Tap to get it.",
  ],
  otherTermux: [
    "not possible",
    "The Termux on this phone takes no commands from other apps, like the one from the Play Store. Those from F-Droid and GitHub do.",
  ],
  noPermission: ["not allowed yet", "Tap to let your assistant run scripts in Termux."],
  externalApps: [
    "one step left",
    "Tap to copy a command and open Termux. Paste it at the prompt and press Enter, then come back. It lets apps that you allowed run commands.",
  ],
  noAnswer: ["no answer", "Termux did not answer. Tap to open it, then come back."],
  ready: ["ready", "Your assistant can run scripts on this phone."],
};
const NO_API =
  " Only commands for the phone’s hardware, such as the torch, also need the Termux:API app.";

export function describePhoneCommands({ state, api }: PhoneCommandsStatus) {
  const [now, help] = STATES[state];
  return {
    title: `Commands in Termux · ${now}`,
    help: state === "ready" && !api ? help + NO_API : help,
  };
}
