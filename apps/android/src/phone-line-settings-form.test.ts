import { afterEach, beforeEach, expect, test } from "bun:test";
import { DEFAULT_PHONE_LINE_SETTINGS, type PhoneLineSettingsUpdate } from "@overseer/protocol";
import type { CompanionModeStatus, NativeAudioStatus } from "./phone-line-controller.ts";
import { finishPhoneSetup, renderAndroidPhoneLineSettings } from "./phone-line-settings.ts";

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
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mount(
  requestShizukuPermission = async (): Promise<NativeAudioStatus | null> => ({
    ...audio,
    mode: "shizuku",
    available: true,
    reason: null,
    shizukuPermissionGranted: true,
  }),
) {
  const root = new ElementStub("div");
  const result = new ElementStub("output");
  const puts: PhoneLineSettingsUpdate[] = [];
  const settings = {
    ...DEFAULT_PHONE_LINE_SETTINGS,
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
    getNativeAudioStatus: async () => audio,
    requestShizukuPermission,
    getCompanionStatus: async () => companion,
    configureCompanionMode: async (enabled) => ({
      ...companion,
      companionModeEnabled: enabled,
      deviceRole: enabled ? "outbound_companion" : "disabled",
    }),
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

test("device controls update in place and keep the unsaved draft", async () => {
  const form = await mount();
  const surname = form.field("Kate surname");
  surname.value = "Draftname";

  const toggle = form.byId("android-phone-companion-mode");
  toggle.checked = true;
  toggle.dispatchEvent(new Event("change"));
  await settle();
  expect(form.root.textContent).toContain("Outbound-Only Companion");
  expect(toggle.checked).toBe(true);

  const grant = form.button("Grant Shizuku Permission");
  grant.click();
  await settle();
  expect(form.root.textContent).toContain("Native Audio Ready (Shizuku)");
  expect(grant.hidden).toBe(true);

  expect(form.field("Kate surname")).toBe(surname);
  await form.submit();
  expect(form.puts).toHaveLength(1);
  expect(form.puts[0]).toMatchObject({ expectedRevision: 1, kateSurname: "Draftname" });
  expect("ownerPassphrase" in form.puts[0]!).toBe(false);
});

test("a refused Shizuku request is reported and can be retried", async () => {
  const form = await mount(() => Promise.reject(new Error("Permission denied")));
  form.button("Grant Shizuku Permission").click();
  await settle();
  expect(form.result.textContent).toBe("Permission denied");
  expect(form.result.dataset.error).toBe("true");
  expect(form.button("Grant Shizuku Permission")).toMatchObject({ hidden: false, disabled: false });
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

test("setup is consumed once after resolution and reports missing access", async () => {
  const { settings } = await mount();
  const here = crypto.randomUUID();
  let marker: string | null = here;
  const storage = {
    getItem: () => marker,
    removeItem: () => {
      marker = null;
    },
  };
  const controller = {
    configureCompanionMode: async () => ({ ...companion, companionModeEnabled: true }),
    getNativeAudioStatus: async () => audio,
  };
  const selected = { ...settings, outboundCompanionDeviceId: here };
  expect(
    await finishPhoneSetup({ ...settings, fullLineDeviceId: here }, here, storage, controller),
  ).toContain("full line");
  expect(await finishPhoneSetup(selected, here, storage, controller)).toBeUndefined();
  marker = here;
  expect(await finishPhoneSetup(settings, here, storage, controller)).toBeUndefined();
  expect(marker).toBeNull();
  marker = here;
  expect(await finishPhoneSetup(selected, here, storage, controller)).toContain("Grant Shizuku");
  marker = here;
  expect(
    await finishPhoneSetup(selected, here, storage, {
      ...controller,
      configureCompanionMode: async () => {
        throw new Error("offline");
      },
    }),
  ).toContain("companion mode");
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
