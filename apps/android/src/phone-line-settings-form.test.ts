import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  DEFAULT_PHONE_LINE_SETTINGS,
  type PhoneLineDeviceHealth,
  phoneLineDeviceHealthSchema,
  type PhoneLineDeviceRole,
  type PhoneLineSettings,
  type PhoneLineSettingsUpdate,
  type PhonesForCalls,
  type PhonesForCallsUpdate,
} from "@overseer/protocol";
import type { CompanionModeStatus, NativeAudioStatus } from "./phone-line-controller.ts";
import { renderAndroidPhoneLineSettings } from "./phone-line-settings.ts";
import {
  followPhoneChoice,
  type NextTap,
  readyToCall,
  type ThisPhone,
} from "./phones-for-calls.ts";

class ElementStub extends EventTarget {
  [key: string]: unknown;
  id = "";
  value = "";
  type = "";
  className = "";
  hidden = false;
  disabled = false;
  checked = false;
  dataset: Record<string, string> = {};
  children: ElementStub[] = [];
  attributes = new Map<string, string>();
  #text = "";
  readonly tag: string;
  constructor(tag: string) {
    super();
    this.tag = tag;
  }
  get textContent(): string {
    return this.#text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.children = [];
    this.#text = value;
  }
  append(...children: ElementStub[]) {
    this.children.push(...children);
  }
  replaceChildren() {
    this.children = [];
  }
  add(option: OptionStub) {
    if (option.selected || !this.children.length) this.value = option.value;
    this.children.push(option);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  all(): ElementStub[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
  contains(node: unknown) {
    return node === this || this.all().includes(node as ElementStub);
  }
  querySelectorAll(tag: string) {
    return this.all().filter((node) => node.tag === tag);
  }
  querySelector() {
    return this.all().find((node) => node.type === "submit") ?? null;
  }
  focus() {
    page.activeElement = this;
  }
  click() {
    this.dispatchEvent(new Event("click"));
  }
}
class OptionStub extends ElementStub {
  selected: boolean;
  constructor(label: string, value: string, _default = false, selected = false) {
    super("option");
    this.textContent = label;
    this.value = value;
    this.selected = selected;
  }
}

const page = {
  body: new ElementStub("body"),
  activeElement: null as ElementStub | null,
  createElement: (tag: string) => new ElementStub(tag),
};
const real = { document: globalThis.document, Option: globalThis.Option };
beforeEach(() => {
  page.activeElement = page.body;
  Object.assign(globalThis, { document: page, Option: OptionStub });
});
afterEach(() => {
  Object.assign(globalThis, real);
});

const audio: NativeAudioStatus = {
  mode: "unavailable",
  available: false,
  active: false,
  reason: "shizuku_permission_required",
  txStrategy: null,
  shizukuRunning: true,
  shizukuPermissionGranted: false,
  hasTelephonyDevices: true,
  audioBackend: "auto",
};
const companion: CompanionModeStatus = {
  companionModeEnabled: false,
  deviceRole: "disabled",
  allowBluetoothListenIn: false,
  activeCompanionCall: false,
  activeCompanionCallId: null,
};
const mayCall = {
  readPhoneState: true,
  callPhone: true,
  answerPhoneCalls: true,
  readCallLog: true,
};
/** The phone's own check, as PhoneLineHealthSamplesTest.java has written it down. */
const samples: Record<string, unknown> = await Bun.file(
  new URL("../../../packages/protocol/src/phone-line-health-samples.json", import.meta.url),
).json();
const health = (sample = "own phone"): PhoneLineDeviceHealth =>
  phoneLineDeviceHealthSchema.parse(samples[sample]);
/** The owner's own phone, set up for calls but for the permission to use Shizuku. */
const ownPhone: ThisPhone = {
  companion: { ...companion, companionModeEnabled: true, deviceRole: "outbound_companion" },
  health: health("own phone without the Shizuku permission"),
  audio,
  permissions: mayCall,
};
const HOME: PhonesForCalls["phones"][number] = {
  role: "full_line",
  name: "Home",
  isThisPhone: false,
  isReachable: true,
  readiness: "ready",
  missing: [],
};
const OWN: typeof HOME = { ...HOME, role: "outbound_companion", name: "Pocket", isThisPhone: true };

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mount({
  phones = [HOME, OWN],
  self = ownPhone,
  usual = "outbound_companion",
  canCall = true,
  askOwnerPassphrase,
  tap = async () => {
    self = { ...self, health: health() };
  },
}: {
  phones?: PhonesForCalls["phones"];
  self?: ThisPhone;
  usual?: PhonesForCalls["usual"];
  canCall?: boolean;
  askOwnerPassphrase?: boolean | undefined;
  tap?: (next: NextTap) => Promise<unknown>;
} = {}) {
  let known: PhonesForCalls = { revision: 1, usual, canCall, phones };
  const choices: PhonesForCallsUpdate[] = [];
  const root = new ElementStub("div");
  const result = new ElementStub("output");
  const puts: PhoneLineSettingsUpdate[] = [];
  const settings = {
    ...DEFAULT_PHONE_LINE_SETTINGS,
    // The service sends this switch only while it is on.
    askOwnerPassphrase,
    ownerPhoneNumbers: ["+15550100001", "+15550100002"],
    revision: 1,
    hasOwnerPassphrase: false,
  };
  const updateRouting = await renderAndroidPhoneLineSettings({
    root: root as unknown as HTMLElement,
    resultOutput: result as unknown as HTMLElement,
    personas: [{ id: "marta-public", displayName: "Marta", revision: 1, audience: "public" }],
    get: async () => settings,
    put: async (body) => {
      puts.push(body);
      return settings;
    },
    phonesForCalls: {
      get: async () => known,
      choose: async (update) => {
        choices.push(update);
        const { callsFromHere } = update;
        if (callsFromHere !== undefined)
          known = { ...known, phones: callsFromHere ? [HOME, OWN] : [HOME] };
        return (known = {
          ...known,
          usual: update.usual ?? "outbound_companion",
          revision: known.revision + 1,
        });
      },
      askThisPhone: async () => self,
      tap,
    },
  });
  const find = (match: (node: ElementStub) => boolean) => {
    const node = root.all().find(match);
    if (!node) throw new Error("The form has no such control");
    return node;
  };
  return {
    root,
    updateRouting,
    settings,
    result,
    puts,
    choices,
    async change(id: string, to: Partial<ElementStub>) {
      const control = find((node) => node.id === id);
      Object.assign(control, to).dispatchEvent(new Event("change"));
      await settle();
    },
    button: (text: string) => find((node) => node.tag === "button" && node.textContent === text),
    field: (label: string) =>
      find((node) => node.tag === "label" && node.textContent.startsWith(label))
        .all()
        .at(-1)!,
    named: (label: string) => find((node) => node.attributes.get("aria-label") === label),
    byId: (id: string) => find((node) => node.id === id),
    async submit() {
      find((node) => node.tag === "form").dispatchEvent(new Event("submit", { cancelable: true }));
      await settle();
    },
  };
}

test("choosing a phone keeps the current settings draft and saves against the new revision", async () => {
  const form = await mount();
  form.field("Answer ring delay (rings)").value = "4";
  const outboundCompanionDeviceId = crypto.randomUUID();
  form.updateRouting?.({
    ...form.settings,
    revision: 4,
    paCalendarName: "Updated",
    outboundCompanionDeviceId,
    defaultOutboundDeviceRole: "outbound_companion",
  });
  await form.submit();
  expect(form.puts[0]).toMatchObject({
    expectedRevision: 4,
    paCalendarName: "Updated",
    answerRingDelay: 4,
    outboundCompanionDeviceId,
  });
});

test.each([
  ["on", undefined, true],
  ["off", true, undefined],
])("the passphrase switched %s elsewhere is kept with the draft", async (_way, before, after) => {
  const form = await mount({ askOwnerPassphrase: before });
  form.field("Answer ring delay (rings)").value = "4";
  form.updateRouting?.({ ...form.settings, revision: 3, askOwnerPassphrase: after });
  await form.submit();
  expect(form.puts).toEqual([
    expect.objectContaining({ answerRingDelay: 4, askOwnerPassphrase: !!after }),
  ]);
});

test("the passphrase is asked for on calls from the owner's number only if they switch it on", async () => {
  const form = await mount();
  const ask = form.byId("android-phone-ask-passphrase");
  expect(ask.checked).toBe(false);
  expect(form.root.textContent).toContain("Ask for the passphrase when I call from my own number");
  await form.submit();
  expect(form.puts.at(-1)).toMatchObject({ askOwnerPassphrase: false });
  // Saving draws the form again.
  form.byId("android-phone-ask-passphrase").checked = true;
  await form.submit();
  expect(form.puts.at(-1)).toMatchObject({ askOwnerPassphrase: true });
});

test("the phone for calls is chosen in place and keeps the unsaved draft", async () => {
  const form = await mount({ phones: [HOME, { ...OWN, isThisPhone: false }] });
  const surname = form.field("Kate surname");
  surname.value = "Draftname";
  expect(form.root.textContent).toContain("This phone does not place calls");

  await form.change("android-phone-calls-from-here", { checked: true });
  expect(form.choices).toEqual([{ expectedRevision: 1, callsFromHere: true }]);
  expect(form.result.textContent).toBe("Calls now go out from this phone instead of Pocket.");
  expect(form.byId("android-phone-calls-from-here").checked).toBe(true);
  expect(form.root.textContent).toContain("Pocket (this phone)");

  await form.change("android-phone-for-calls", { value: "full_line" });
  expect(form.choices.at(-1)).toEqual({ expectedRevision: 2, usual: "full_line" });
  expect(form.byId("android-phone-for-calls").value).toBe("full_line");

  expect(form.field("Kate surname")).toBe(surname);
  await form.submit();
  expect(form.puts).toHaveLength(1);
  expect(form.puts[0]).toMatchObject({ expectedRevision: 1, kateSurname: "Draftname" });
  expect("ownerPassphrase" in form.puts[0]!).toBe(false);
});

test("the one next tap is offered, and goes away once the phone is ready", async () => {
  const form = await mount();
  const next = form.button("Allow Shizuku");
  expect(next.hidden).toBe(false);
  next.focus();
  next.click();
  // Android takes the focus from a control that is switched off.
  expect(next.disabled).toBe(false);
  await settle();
  expect(form.root.textContent).toContain("Ready to place calls");
  expect(next.hidden).toBe(true);
  expect(page.activeElement?.attributes.get("role")).toBe("status");
});

test("a tap that Android refuses is reported and can be repeated", async () => {
  const form = await mount({ tap: () => Promise.reject(new Error("Permission denied")) });
  form.button("Allow Shizuku").click();
  await settle();
  expect(form.result.textContent).toBe("Permission denied");
  expect(form.result.dataset.error).toBe("true");
  expect(form.button("Allow Shizuku")).toMatchObject({ hidden: false, disabled: false });
});

test("a permission that Android no longer asks for is not passed over in silence", async () => {
  for (const refused of [{ callPhone: false }, { answerPhoneCalls: false }]) {
    const self = { ...ownPhone, health: health(), permissions: { ...mayCall, ...refused } };
    const form = await mount({ self, tap: async () => undefined });
    form.button("Allow phone calls").click();
    await settle();
    expect(form.result.textContent).toContain("Android settings");
  }
});

test("the usual phone says what it lacks also on another phone", async () => {
  const missing = ["Shizuku is not running on it."];
  const away = { ...OWN, isThisPhone: false, readiness: "not_ready" as const, missing };
  const form = await mount({ phones: [{ ...HOME, isThisPhone: true }, away] });
  const note = form.byId("android-phone-for-calls").attributes.get("aria-describedby")!;
  expect(form.byId(note).textContent).toBe("Pocket: Shizuku is not running on it.");
  // The line places calls anyway.
  expect(form.field("Your assistant may call from this phone")).toBeDefined();
  expect(
    form.root.all().find((node) => node.textContent === "Your assistant may call from this phone")!
      .hidden,
  ).toBe(true);
});

test("a phone that was removed is not passed off as the one for calls", async () => {
  const form = await mount({ phones: [HOME] });
  expect(form.root.textContent).toContain("was removed, so no call goes out");
  const usual = form.byId("android-phone-for-calls");
  expect(usual.children[0]!.textContent).toBe("Choose a phone");
  await form.change("android-phone-for-calls", { value: "full_line" });
  expect(form.root.textContent).not.toContain("was removed");

  const none = await mount({ phones: [], usual: "auto", canCall: false });
  expect(none.root.textContent).toContain("No phone is set up for outgoing calls");
  expect(none.root.textContent).toContain("This device cannot place calls");
  const offer = none.root
    .all()
    .find((node) => node.textContent === "Your assistant may call from this phone")!;
  expect(offer.hidden).toBe(true);
});

const LINE: typeof HOME = { ...HOME, isThisPhone: true };
const newProblem = {
  ...health("own phone with no sound of calls"),
  actionableAlerts: [
    { code: "brand_new", severity: "error" as const, summary: "New", remediation: "Repair it." },
  ],
};

test.each<[string, typeof OWN | undefined, Partial<ThisPhone>, string, NextTap | undefined]>([
  ["is not chosen", undefined, {}, "does not place calls", undefined],
  ["is off", OWN, { health: health("not used for calls") }, "switched off", "switch_on"],
  ["is still what it was before", LINE, { health: health() }, "switched off", "switch_on"],
  [
    "is chosen during a call",
    LINE,
    { companion: { ...companion, waitingDeviceRole: "full_line" } },
    "once the call is over",
    undefined,
  ],
  [
    "is withdrawn during its call",
    undefined,
    { companion: { ...companion, waitingDeviceRole: "disabled" } },
    "once the call is over",
    undefined,
  ],
  [
    "is the phone app",
    OWN,
    { health: health("own phone that is the phone app") },
    "is the",
    "choose_phone_app",
  ],
  ["may not use Shizuku", OWN, {}, "may not use Shizuku", "allow_shizuku"],
  [
    "has no Shizuku running",
    OWN,
    { health: health("own phone without Shizuku") },
    "Shizuku is not running",
    "open_shizuku",
  ],
  [
    "has no Shizuku running and is asleep",
    OWN,
    { health: health("own phone without Shizuku, away") },
    "Shizuku is not running",
    "open_shizuku",
  ],
  [
    "gives no sound of calls",
    OWN,
    { health: health("own phone with no sound of calls") },
    "cannot speak on this phone",
    undefined,
  ],
  [
    "is set to a headset that only the line can use",
    OWN,
    {
      health: health("own phone set to the headset"),
      audio: { ...audio, available: true, audioBackend: "vocalis" },
    },
    "set to the headset",
    "choose_sound",
  ],
  [
    "may not call",
    OWN,
    { health: health(), permissions: { ...mayCall, callPhone: false } },
    "may not make phone calls",
    "allow_calls",
  ],
  ["has no SIM", OWN, { health: health("own phone without a SIM") }, "no active SIM", undefined],
  [
    "is in airplane mode",
    OWN,
    { health: health("own phone in airplane mode") },
    "airplane mode",
    "leave_airplane_mode",
  ],
  ["is ready", OWN, { health: health() }, "Ready", undefined],
  ["is asleep", OWN, { health: health("own phone, away") }, "Ready", undefined],
  ["was long asleep", OWN, { health: health("own phone, silent for long") }, "Ready", undefined],
  [
    "is away and cannot be woken",
    { ...OWN, isReachable: false },
    { health: health("own phone, away") },
    "cannot reach this phone",
    undefined,
  ],
  ["says nothing", OWN, { health: null }, "Not known", undefined],
  ["names something new", OWN, { health: newProblem }, "cannot place calls", undefined],
  [
    "is the line without the phone app",
    LINE,
    { health: health("line without the phone app") },
    "is not the phone app",
    "become_phone_app",
  ],
  [
    "is the line after a restart",
    LINE,
    { health: health("line without Shizuku") },
    "Shizuku is not running",
    "open_shizuku",
  ],
  [
    "is the line without its headset, although Shizuku runs",
    LINE,
    { health: health("line without its headset") },
    "headset for calls is not connected",
    "choose_sound",
  ],
  [
    "is the line without its headset and asleep",
    LINE,
    { health: health("line without its headset, away") },
    "headset for calls is not connected",
    "choose_sound",
  ],
  [
    "is the line whose headset has no service",
    LINE,
    { health: health("line whose headset has no service") },
    "headset for calls does not work",
    "choose_sound",
  ],
  ["is the line", LINE, { health: health("line") }, "Ready", undefined],
])("a phone that %s names one next tap at most", (_, chosen, state, title, tap) => {
  const ready = readyToCall(chosen, { ...ownPhone, ...state });
  expect(ready.title).toContain(title);
  expect(ready.next?.tap).toBe(tap);
  expect(ready.tone === "ready").toBe(title === "Ready");
});

test("a phone is called ready only if a call gets out, or once it is woken", () => {
  const wrong = Object.keys(samples).filter((name) => {
    const checked = health(name);
    const chosen = { role: checked.role, isReachable: true } as typeof OWN;
    const { tone } = readyToCall(chosen, { ...ownPhone, health: checked });
    const isFine = checked.actionableAlerts.every(({ code }) => code.startsWith("daemon_"));
    return (tone === "ready") !== isFine;
  });
  expect(wrong).toEqual([]);
});

test("a bad number is explained at its field, and Enter adds instead of saving", async () => {
  const form = await mount();
  const input = form.named("Add owner phone number");
  const enter = () => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Enter" });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  };
  input.value = "12";
  expect(enter()).toBe(true);
  expect(input.attributes.get("aria-invalid")).toBe("true");
  expect(form.byId(input.attributes.get("aria-describedby")!).textContent).toContain("E.164");

  input.value = "+441632960123";
  enter();
  expect(input.attributes.has("aria-invalid")).toBe(false);
  expect(form.named("Remove +441632960123")).toBeDefined();
  expect(form.puts).toEqual([]);
});

test("removing numbers keeps focus on the list, then on Add", async () => {
  const form = await mount();
  form.named("Remove +15550100001").click();
  expect(page.activeElement).toBe(form.named("Remove +15550100002"));
  form.named("Remove +15550100002").click();
  expect(page.activeElement).toBe(form.button("Add"));
});

test("a draft the schema refuses is explained in words and not sent", async () => {
  const form = await mount();
  form.field("Kate surname").value = " ";
  await form.submit();
  expect(form.result.textContent).toBe("Enter Kate's surname, up to 64 characters.");
  expect(form.result.dataset.error).toBe("true");
  expect(form.puts).toEqual([]);
});

test("a phone goes by the choice that the service keeps, whenever it was made", async () => {
  const { settings } = await mount();
  const here = crypto.randomUUID();
  let role = "disabled" as PhoneLineDeviceRole;
  let isInCall = false;
  let waiting = null as PhoneLineDeviceRole | null;
  let isOffline = false;
  let marker: string | null = null;
  const status = () => ({
    ...companion,
    companionModeEnabled: role === "outbound_companion",
    deviceRole: role,
    waitingDeviceRole: waiting,
  });
  const follow = (chosen: Partial<PhoneLineSettings>) =>
    followPhoneChoice(
      { ...settings, ...chosen },
      here,
      { getItem: () => marker, removeItem: () => (marker = null) },
      {
        getCompanionStatus: async () => status(),
        followDeviceRole: async (next) => {
          if (isOffline) throw new Error("offline");
          waiting = isInCall && next !== role ? next : null;
          if (!waiting) role = next;
          return status();
        },
        getDeviceHealth: async () => ownPhone.health!,
        getNativeAudioStatus: async () => audio,
        getPhonePermissionsStatus: async () => mayCall,
      },
    );
  const chosen = { outboundCompanionDeviceId: here };

  // Chosen on another device, long after pairing.
  expect(await follow(chosen)).toBeUndefined();
  expect(role).toBe("outbound_companion");
  // It becomes the line also while it is not connected and nobody else can tell it.
  await follow({ fullLineDeviceId: here });
  expect(role).toBe("full_line");
  await follow(chosen);

  // A change of mind during a call leaves nothing behind.
  isInCall = true;
  await follow({});
  expect({ role, waiting }).toEqual({ role: "outbound_companion", waiting: "disabled" });
  await follow(chosen);
  expect({ role, waiting }).toEqual({ role: "outbound_companion", waiting: null });
  isInCall = false;
  await follow({});
  expect(role).toBe("disabled");

  // Right after pairing the owner is told, and a failed attempt is made again.
  marker = here;
  isOffline = true;
  expect(await follow(chosen)).toContain("tries again");
  expect(marker).toBe(here);
  isOffline = false;
  expect(await follow(chosen)).toContain("Overseer may not use Shizuku yet");
  expect(role).toBe("outbound_companion");
  expect(marker).toBeNull();
  expect(await follow(chosen)).toBeUndefined();

  marker = here;
  expect(await follow({ fullLineDeviceId: here })).toContain("full line");
  marker = here;
  expect(await follow({})).toBeUndefined();
  expect(marker).toBeNull();
});

test("a missed revision cannot silently overwrite a conflicting draft", async () => {
  const form = await mount();
  form.field("Answer ring delay (rings)").value = "4";
  form.updateRouting?.({ ...form.settings, revision: 4, answerRingDelay: 6 });
  await form.submit();
  expect(form.result.textContent).toContain("changed elsewhere");
  expect(form.puts).toHaveLength(0);
  expect(form.field("Answer ring delay (rings)").value).toBe("4");
});
