import type {
  PhoneLineDeviceHealth,
  PhoneLineDeviceRole,
  PhoneLineSettings,
  PhonesForCalls,
  PhonesForCallsUpdate,
} from "@overseer/protocol";
import type {
  CompanionModeStatus,
  NativeAudioStatus,
  PhoneLineController,
  PhonePermissionsStatus,
} from "./phone-line-controller.ts";

/** What one tap on this phone does about whatever keeps it from placing calls. */
export type NextTap =
  | "switch_on"
  | "become_phone_app"
  | "choose_phone_app"
  | "open_shizuku"
  | "allow_shizuku"
  | "allow_calls"
  | "choose_sound"
  | "leave_airplane_mode";

/** What this phone says of itself. Null where it did not say. */
export type ThisPhone = {
  companion: CompanionModeStatus | null;
  /** What it checks itself before it places a call. */
  health: PhoneLineDeviceHealth | null;
  audio: NativeAudioStatus | null;
  permissions: PhonePermissionsStatus | null;
};

export type ReadyToCall = {
  tone: "ready" | "action" | "fallback" | "off";
  title: string;
  detail: string;
  next?: { tap: NextTap; label: string };
};

type PhoneForCalls = PhonesForCalls["phones"][number];

const OPEN_SHIZUKU: ReadyToCall = {
  tone: "action",
  title: "Shizuku is not running",
  detail:
    "Your assistant needs it to hear and speak on calls. It stops whenever the phone restarts. Open it and start it there.",
  next: { tap: "open_shizuku", label: "Open Shizuku" },
};
const ALLOW_CALLS: ReadyToCall = {
  tone: "action",
  title: "Overseer may not make phone calls yet",
  detail: "Your assistant needs this permission to place calls and to hang up.",
  next: { tap: "allow_calls", label: "Allow phone calls" },
};

/** What the phone found missing, the first thing to do first. */
const MISSING: Record<string, ReadyToCall> = {
  role_dialer_not_held: {
    tone: "action",
    title: "Overseer is not the phone app here",
    detail: "It has to be, so that your assistant can take and place calls on this phone.",
    next: { tap: "become_phone_app", label: "Make Overseer the phone app" },
  },
  role_conflict: {
    tone: "action",
    title: "Overseer is the phone app here",
    detail:
      "That is only for the phone with your assistant's own line. Make your usual phone app the default again.",
    next: { tap: "choose_phone_app", label: "Choose the phone app" },
  },
  shizuku_permission_required: {
    tone: "action",
    title: "Overseer may not use Shizuku yet",
    detail: "Your assistant needs it to hear and speak on calls.",
    next: { tap: "allow_shizuku", label: "Allow Shizuku" },
  },
  shizuku_not_running: OPEN_SHIZUKU,
  native_audio_unavailable: {
    tone: "fallback",
    title: "Your assistant cannot speak on this phone",
    detail: "It gives no app the sound of its calls. Choose another phone for outgoing calls.",
  },
  precise_call_observer_unavailable: OPEN_SHIZUKU,
  vocalis_headset_disconnected: {
    tone: "action",
    title: "The headset for calls is not connected",
    detail: "Connect it, or choose another way for the sound of calls.",
    next: { tap: "choose_sound", label: "Choose the sound of calls" },
  },
  vocalis_gateway_unhealthy: {
    tone: "action",
    title: "The headset for calls does not work right now",
    detail:
      "The service that carries its sound is not running. You can also choose another way for the sound of calls.",
    next: { tap: "choose_sound", label: "Choose the sound of calls" },
  },
  no_sim: {
    tone: "fallback",
    title: "This phone has no active SIM",
    detail: "Insert a SIM card or switch on an eSIM. Without one no call goes out.",
  },
  airplane_mode: {
    tone: "action",
    title: "This phone is in airplane mode",
    detail: "Switch it off to place calls. Calls over Wi-Fi also work, if your provider has them.",
    next: { tap: "leave_airplane_mode", label: "Open airplane mode settings" },
  },
};
/** The connection, and nothing about the phone itself. */
const AWAY = new Set(["daemon_disconnected", "daemon_stale"]);
/** The headset is for the line only. */
const NEEDS_OWN_SOUND: ReadyToCall = {
  tone: "action",
  title: "The sound of calls is set to the headset",
  detail:
    "Your assistant can only call from this phone with the sound on the phone itself. Choose Automatic for the sound of calls.",
  next: { tap: "choose_sound", label: "Choose the sound of calls" },
};

/**
 * Whether this phone can place calls. If not, it names one thing, the first that has to be done. The
 * phone's own check before a call decides, so that the two never disagree.
 */
export function readyToCall(
  chosen: Pick<PhoneForCalls, "role" | "isReachable"> | undefined,
  { companion, health, audio, permissions }: ThisPhone,
  canCall = true,
): ReadyToCall {
  if (!canCall)
    return {
      tone: "off",
      title: "This device cannot place calls",
      detail: "Open Overseer on a phone to let your assistant call from it.",
    };
  if (companion?.waitingDeviceRole)
    return {
      tone: "off",
      title: "This changes once the call is over",
      detail: "The call that is open now goes on as it began.",
    };
  if (!chosen)
    return {
      tone: "off",
      title: "This phone does not place calls",
      detail:
        "Switch it on below, and your assistant can call from this phone. Your own phone app stays as it is.",
    };
  if (!health)
    return {
      tone: "off",
      title: "Not known whether this phone can place calls",
      detail: "It has not said whether your assistant can hear and speak on its calls.",
    };
  if (health.role !== chosen.role)
    return {
      tone: "action",
      title: "Calls are still switched off here",
      detail: "This phone was chosen for calls, but they are not switched on yet.",
      next: { tap: "switch_on", label: "Switch on calls" },
    };

  const problems = health.actionableAlerts.filter(({ severity }) => severity !== "info");
  const onPhone = problems.filter(({ code }) => !AWAY.has(code));
  const isAway = onPhone.length < problems.length;
  const isMissing = (code: string) => onPhone.some((problem) => problem.code === code);
  const mayCall = !permissions || (permissions.callPhone && permissions.answerPhoneCalls);
  const code = Object.keys(MISSING).find(isMissing);
  if (code === "native_audio_unavailable" && audio?.audioBackend === "vocalis")
    return NEEDS_OWN_SOUND;
  if (!mayCall && (!code || code === "no_sim" || code === "airplane_mode")) return ALLOW_CALLS;
  if (code) return MISSING[code]!;

  if (isAway && !chosen.isReachable)
    return {
      tone: "action",
      title: "Overseer cannot reach this phone",
      detail:
        "It is not connected, and it cannot be woken for a call. Check its internet connection and open Overseer again.",
    };
  // Between calls it need not be connected. It is woken when a call is placed.
  if (!health.outboundDialReady && (onPhone.length || !isAway))
    return {
      tone: "fallback",
      title: "This phone cannot place calls yet",
      detail: onPhone.map(({ summary }) => `${summary}.`).join(" "),
    };
  return {
    tone: "ready",
    title: "Ready to place calls",
    detail: "Your assistant can call from this phone.",
  };
}

type AskedPhone = Pick<
  PhoneLineController,
  "getCompanionStatus" | "getDeviceHealth" | "getNativeAudioStatus" | "getPhonePermissionsStatus"
>;

export async function askThisPhone(controller: AskedPhone): Promise<ThisPhone> {
  const [companion, health, audio, permissions] = await Promise.all([
    controller.getCompanionStatus().catch(() => null),
    controller.getDeviceHealth().catch(() => null),
    controller.getNativeAudioStatus().catch(() => null),
    controller.getPhonePermissionsStatus().catch(() => null),
  ]);
  return { companion, health, audio, permissions };
}

/**
 * The service keeps which phone places calls. This one goes by that, also if it was chosen while it
 * was off or on another device. Returns what to tell the owner after they have paired it.
 */
export async function followPhoneChoice(
  settings: PhoneLineSettings,
  here: string,
  storage: Pick<Storage, "getItem" | "removeItem">,
  controller: Pick<PhoneLineController, "followDeviceRole"> & AskedPhone,
): Promise<string | undefined> {
  const isLine =
    (settings.fullLineDeviceId ?? settings.routing?.environmentFullLineDeviceId) === here;
  const isChosen = !isLine && settings.outboundCompanionDeviceId === here;
  const role: PhoneLineDeviceRole = isLine
    ? "full_line"
    : isChosen
      ? "outbound_companion"
      : "disabled";
  let mode = await controller.getCompanionStatus().catch(() => null);
  if (mode) {
    const { companionModeEnabled, deviceRole, waitingDeviceRole } = mode;
    const isFollowed = companionModeEnabled === isChosen && (!isLine || deviceRole === role);
    if (waitingDeviceRole ? waitingDeviceRole !== role : !isFollowed)
      mode = await controller.followDeviceRole(role).catch(() => mode);
  }

  if (storage.getItem("phone-setup") !== here || settings.routing?.choices.length) return;
  if (isChosen && !mode?.companionModeEnabled)
    return "This phone was chosen for outgoing calls, but they could not be switched on. Overseer tries again when you next open it.";
  storage.removeItem("phone-setup");
  if (isLine) return "This phone is selected for the full line.";
  if (!isChosen) return;
  const { title, detail } = readyToCall(
    { role: "outbound_companion", isReachable: true },
    await askThisPhone(controller),
  );
  return `This phone was chosen for outgoing calls. ${title}. ${detail}`;
}

export type PhonesForCallsOptions = {
  get(): Promise<PhonesForCalls>;
  choose(update: PhonesForCallsUpdate): Promise<PhonesForCalls>;
  askThisPhone(): Promise<ThisPhone>;
  /** Resolves once the owner has answered, or has been taken there. */
  tap(next: NextTap): Promise<unknown>;
  report(text: string, isError?: boolean): void;
  isConflict(error: unknown): boolean;
  refreshSelect?(select: HTMLSelectElement): void;
};

const NOT_KNOWN: ThisPhone = { companion: null, health: null, audio: null, permissions: null };

/** The controls for which phone calls go out from, and whether this one is ready for them. */
export function phonesForCallsControls(options: PhonesForCallsOptions) {
  const status = document.createElement("div");
  status.className = "phone-audio-status";
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  const title = document.createElement("strong");
  title.className = "phone-audio-status__title";
  const detail = document.createElement("p");
  detail.className = "phone-audio-status__detail";
  status.append(title, detail);
  const nextButton = document.createElement("button");
  nextButton.type = "button";
  nextButton.className = "phone-audio-status__action";

  const fromHere = document.createElement("input");
  fromHere.id = "android-phone-calls-from-here";
  fromHere.type = "checkbox";
  fromHere.setAttribute("role", "switch");
  const fromHereRow = document.createElement("label");
  fromHereRow.className = "phone-line-toggle";
  const fromHereText = document.createElement("span");
  fromHereText.textContent = "Your assistant may call from this phone";
  fromHereRow.append(fromHereText, fromHere);

  const usual = document.createElement("select");
  usual.id = "android-phone-for-calls";
  const usualField = document.createElement("label");
  usualField.className = "phone-line-field";
  usualField.textContent = "Phone for outgoing calls";
  usualField.append(usual);
  const otherPhone = document.createElement("small");
  otherPhone.id = "android-phone-for-calls-note";
  otherPhone.className = "settings-note";
  usual.setAttribute("aria-describedby", otherPhone.id);

  let known: PhonesForCalls | undefined;
  let phone = NOT_KNOWN;
  let next: ReadyToCall["next"];
  let busy = false;
  let latest = 0;

  const show = () => {
    const here = known?.phones.find(({ isThisPhone }) => isThisPhone);
    const state: ReadyToCall = known
      ? readyToCall(here, phone, known.canCall)
      : {
          tone: "off",
          title: "Not known whether this phone places calls",
          detail: "Overseer could not be asked. It is asked again when you come back to this page.",
        };
    status.dataset.tone = state.tone;
    title.textContent = state.title;
    detail.textContent = state.detail;
    next = state.next;
    const hadFocus = document.activeElement === nextButton;
    nextButton.hidden = !next;
    nextButton.textContent = next?.label ?? "";
    if (hadFocus && !next) status.focus();

    // The phone with the line places calls anyway.
    fromHereRow.hidden = !known?.canCall || here?.role === "full_line";
    fromHere.checked = !!here;

    const isUsualGone =
      known && known.usual !== "auto" && !known.phones.some(({ role }) => role === known!.usual);
    usualField.hidden = !known?.phones.length;
    usual.replaceChildren();
    if (known && isUsualGone) usual.add(new Option("Choose a phone", known.usual, false, true));
    for (const { role, name, isThisPhone } of known?.phones ?? [])
      usual.add(
        new Option(isThisPhone ? `${name} (this phone)` : name, role, false, role === known!.usual),
      );
    if (known && (known.phones.length > 1 || known.usual === "auto"))
      usual.add(new Option("Whichever is connected", "auto", false, known.usual === "auto"));
    if (known) usual.value = known.usual;
    options.refreshSelect?.(usual);
    const other = known?.phones.find(
      ({ role, isThisPhone }) => role === known!.usual && !isThisPhone,
    );
    otherPhone.textContent =
      known && !known.phones.length
        ? "No phone is set up for outgoing calls, so your assistant cannot call anybody yet."
        : isUsualGone
          ? "The phone for outgoing calls was removed, so no call goes out. Choose another one."
          : other?.missing.length
            ? `${other.name}: ${other.missing.join(" ")}`
            : "";
    otherPhone.hidden = !otherPhone.textContent;
  };

  /** Both can change while the page is out of sight, so they are asked anew each time. */
  const refresh = async () => {
    const asked = ++latest;
    const [answer, self] = await Promise.all([
      options.get().catch(() => known),
      options.askThisPhone().catch(() => NOT_KNOWN),
    ]);
    if (asked !== latest) return;
    known = answer;
    phone = self;
    show();
  };

  const run = async (work: () => Promise<unknown>) => {
    // Nothing is switched off meanwhile, as that would take the focus away.
    if (busy) return show();
    busy = true;
    try {
      await work();
    } catch (error) {
      const isConflict = options.isConflict(error);
      const text = error instanceof Error ? error.message : "That did not work.";
      options.report(isConflict ? "This was changed elsewhere. Please choose again." : text, true);
    } finally {
      busy = false;
      show();
      await refresh();
    }
  };
  const choose = (update: Omit<PhonesForCallsUpdate, "expectedRevision">, done: string) =>
    run(async () => {
      known = await options.choose({ ...update, expectedRevision: known!.revision });
      options.report(done);
    });

  nextButton.addEventListener("click", () => {
    if (!next) return;
    const { tap } = next;
    void run(async () => {
      options.report("");
      await options.tap(tap);
      // Android does not ask again once it was refused twice, and then says nothing.
      if (tap !== "allow_calls") return;
      const { permissions } = await options.askThisPhone();
      if (!permissions?.callPhone || !permissions.answerPhoneCalls)
        options.report("Not allowed yet. You can also allow it in the Android settings.", true);
    });
  });
  fromHere.addEventListener("change", () => {
    const callsFromHere = fromHere.checked;
    const before = known?.phones.find(
      ({ role, isThisPhone }) => role === "outbound_companion" && !isThisPhone,
    );
    void choose(
      { callsFromHere },
      !callsFromHere
        ? "Your assistant no longer calls from this phone."
        : before
          ? `Calls now go out from this phone instead of ${before.name}.`
          : "Calls now go out from this phone.",
    );
  });
  usual.addEventListener("change", () => {
    const role = usual.value as PhonesForCalls["usual"];
    void choose({ usual: role }, "Phone for outgoing calls saved.");
  });

  show();
  return { elements: [status, nextButton, fromHereRow, usualField, otherPhone], refresh };
}
