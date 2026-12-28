import type { MainPhoneChoice, PhoneLineSettings } from "@overseer/protocol";

export function renderPhoneChoice(
  root: HTMLElement,
  settings: PhoneLineSettings,
  choose: (choice: MainPhoneChoice) => Promise<void>,
  options: { here?: string; later?: () => void } = {},
) {
  root.replaceChildren();
  const routing = settings.routing;
  root.hidden = !routing || (!routing.choices.length && !routing.unavailable.length);
  if (!routing || root.hidden) return;
  const { choices, environmentFullLineDeviceId: environment, unavailable } = routing;
  const fullLine = settings.fullLineDeviceId ?? environment;
  const note = (text: string) => {
    const line = document.createElement("p");
    line.textContent = text;
    root.append(line);
  };
  if (environment && unavailable.includes(environment))
    note("The phone in OVERSEER_PHONE_LINE_DEVICE_ID is unavailable. Check the daemon setting.");
  if (settings.fullLineDeviceId && unavailable.includes(settings.fullLineDeviceId))
    note(
      "The saved full-line phone is no longer available. Choose another in Phone line settings.",
    );
  if (
    settings.outboundCompanionDeviceId &&
    unavailable.includes(settings.outboundCompanionDeviceId)
  )
    note("The saved outgoing phone is no longer available.");
  if (!choices.length) return;

  const title = document.createElement("strong");
  title.textContent = "Which phone should be your main phone for calls?";
  root.append(title);
  if (fullLine && fullLine !== routing.replaceableDeviceId)
    note("This changes outgoing calls only. Incoming calls stay on the full line.");
  const buttons = document.createElement("div");
  const add = (label: string, click: () => void) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", click);
    buttons.append(button);
  };
  const option = (label: string, deviceId: string, replaceDeviceId?: string) =>
    add(label, async () => {
      const controls = buttons.querySelectorAll("button");
      for (const button of controls) button.disabled = true;
      try {
        await choose({ deviceId, expectedRevision: settings.revision, replaceDeviceId });
      } catch {
        error.textContent = "Couldn’t save. Check the connection or reopen Phone line settings.";
      } finally {
        for (const button of controls) button.disabled = false;
      }
    });
  for (const phone of choices) {
    const { deviceId, displayName } = phone;
    const duplicate = choices.some((other) => other !== phone && other.displayName === displayName);
    const suffix =
      deviceId === options.here ? " (this phone)" : duplicate ? " · " + deviceId.slice(0, 8) : "";
    const label = displayName + suffix + (phone.verified ? "" : " · calling unverified");
    option(label, deviceId);
  }
  const old = choices.find((phone) => phone.deviceId === routing.replaceableDeviceId);
  const next = choices.find((phone) => phone.deviceId === routing.pendingDeviceId);
  if (old && next) {
    const target = next.deviceId === options.here ? "this phone" : next.displayName;
    option(
      old.deviceId === fullLine
        ? `Move incoming and outgoing calls to ${target} and remove ${old.displayName}`
        : `Use ${target} and remove the old entry for ${old.displayName}`,
      next.deviceId,
      old.deviceId,
    );
  }
  if (options.later) add("Later", options.later);
  const error = document.createElement("span");
  error.setAttribute("role", "alert");
  root.append(buttons, error);
}
