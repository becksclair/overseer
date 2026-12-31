import {
  defineLocaleCatalog,
  forLocale,
  type PhoneErrandOutcomeClassification,
  type VoiceLocale,
} from "@overseer/protocol";
import type { ErrandBeyond } from "@overseer/provider-openai";
import type { EndedBy, NoPickup } from "./call-end.ts";
import type { ModelRefusal } from "./worker-profiles.ts";

/** What a venue was asked for and has not said. The next call is given these words as they are. */
export type MissingAnswer =
  | "price"
  | "pickup time"
  | "appointment date"
  | "appointment time"
  | "reference number"
  | "confirmation code"
  | "part number"
  | "minimum"
  | "advance notice";

const NOTHING_AGREED = "Nothing was agreed, booked or ordered on this call.";
const NADA_ACORDADO = "En esta llamada no se acordó, reservó ni pidió nada.";

/** What Overseer itself writes around the words of a call, for the owner to read. */
const EN = {
  decisionReply: {
    missing: "Decision card not found.",
    already: "Decision reply already recorded for this request.",
    answered: "Decision card was already answered.",
    newer: "Decision card has been superseded by a newer revision.",
    expired: "Decision card has expired.",
    stale: "Decision card revision or nonce is stale.",
    noText: "Free-text replies are not enabled for this decision card.",
    other: "Provide instructions for Other.",
    finishing: "Decision unavailable during call wrap-up. Retry when the call finishes.",
    active: "The venue call is still active. Wait until it ends to request a status call.",
    choice: "Use Yes to authorize a follow-up call or No to cancel. No call was placed.",
    changed: "The errand changed meanwhile.",
  },
  report: {
    summary: "Outbound call summary",
    callback: "Callback update",
    goal: "Goal",
    number: "Number",
    reference: "Reference",
    date: "Date",
    time: "ETA / Time",
    price: "Price",
    details: "Details",
    callbackWindow: "Callback window",
    calledFrom: "Called from",
    calendar: "Calendar",
    open: "Open",
    notes: "Notes",
    saidYes: (offer: string) => `You said yes to: ${offer}`,
    ringsAgain: (at: string) =>
      `This does not suit you after all, so I am ringing them again to change it (${at}).`,
    /** Nobody on the call heard it, so it must not read like something said or agreed there. */
    unsaid: "Not said on the call. I looked this up or did it myself:",
    looked: "What it says of the calendar comes from looking at it after the call.",
    restInChat: "The rest is in the chat, in the report of this call.",
    /** Stands in place of a report that a cut could turn into its opposite. */
    wholeInInbox: "What was said, with any correction, is in the phone inbox.",
    wholeWithGoal: "What was said, with any correction, is in the call recorded with the goal.",
  },
  label: {
    received: "Information received",
    confirmed: "Confirmed",
    partial: "Partially confirmed",
    pending_callback: "Awaiting callback",
    unanswered: "Unanswered",
    menu: "Only a phone menu",
    escalated: "Needs your input",
    failed: "Failed",
    stillOpen: "Still open",
    unchecked: "Agreed, details unchecked",
    uncertain: "Needs verification",
    declined: "Declined",
    doubted: "Went ahead, please check",
  },
  /** A call that nobody picked up, as far as the phone knows why. */
  noPickup: {
    no_answer: {
      label: "Nobody picked up",
      notes: "It rang, and nobody picked up.",
      followup: "It rang, and nobody picked up",
    },
    busy: { label: "Busy", notes: "The number was busy.", followup: "The number was busy" },
    rejected: {
      label: "Call turned down",
      notes: "They turned the call down without picking up.",
      followup: "They turned the call down",
    },
    bad_number: {
      label: "Number not reachable",
      notes:
        "The network says that this number cannot be reached. It may be wrong or no longer in use.",
      followup: "The number cannot be reached",
    },
    by_owner: {
      label: "You ended the call",
      notes:
        "You ended the call before anybody picked up. I will not ring again unless you ask me to.",
      followup: "You ended the call before anybody picked up",
    },
    no_sound: {
      label: "Hung up, no sound",
      notes:
        "The phone hung up before the call was picked up, because I had no sound on it. Somebody may have picked up at that moment and heard nothing. Look at that phone before the next call from it.",
      followup: "The phone hung up because I had no sound on the call",
    },
    hung_up: {
      label: "Hung up before anybody picked up",
      notes: "The call was hung up on this side before anybody picked up.",
      followup: "Hung up on this side before anybody picked up",
    },
    network_ended: {
      label: "Never got through",
      notes:
        "The call never got through: the network ended it before it rang there. The SIM in the phone that it went out from may be out of credit, or not allowed to call this number. That is likely, but not certain. Another call from the same phone would probably end the same way.",
      followup: "The network ended the call before it rang",
    },
    not_sent: {
      label: "Never went out",
      notes:
        "The call never went out: the phone or its SIM could not start it. It may have no signal, or the SIM may not be allowed to call.",
      followup: "The phone could not start the call",
    },
    unknown: {
      label: "Unanswered",
      notes:
        "The call ended before anybody picked up. The phone did not say why, so it is not known whether it rang there.",
      followup: "Nobody picked up",
    },
  } satisfies Record<NoPickup | "unknown", Record<"label" | "notes" | "followup", string>>,
  /** How a call ended that was picked up. */
  ended: {
    assistant: "I hung up.",
    other_side: "They hung up.",
    network: "The network ended the call.",
    owner: "You ended the call. I will not ring again unless you ask me to.",
    overseer: "The call was ended from Overseer.",
    this_phone: "It was hung up on the phone that it went out from.",
    voice: "My voice connection failed during the call. That was on our side, not theirs.",
    unknown: "The phone did not say who ended the call.",
  } satisfies Record<EndedBy, string>,
  calendar: {
    failed: "The event could not be saved.",
    kept: "Not saved yet, because your phone could not do it. It adds the event once it can, and I will tell you.",
    usable: (names: string) => `Your phone can write to these calendars: ${names}.`,
    looking: "I am still looking whether this is in it, and will tell you.",
    unfinished:
      "I could not finish looking at your calendar after the call, so check whether this is in it.",
    unseen: "Nobody has looked at it since the call ended.",
    missing: "No event was saved. Add it yourself if you want one.",
    unknown: "A save was started, but its result is unknown. Check the calendar.",
    earlier: "An event was already saved for this errand.",
    saved: "Event saved.",
    savedFor: (slot: string, calendar?: string) =>
      `Event saved${calendar ? ` in "${calendar}"` : ""} for ${slot}.`,
    unconfirmed: "The booking itself is not confirmed, so check whether the event should stay.",
    checkTime: "Check that its time still matches.",
    endEstimated: "Nobody said when it ends, so the end is an estimate.",
    unchecked: "It was not checked against what was said on the call.",
  },
  /** An entry that stood in the calendar before a call moved or cancelled it. */
  earlierEntry: {
    moved: (title: string, from: string, to: string, calendar?: string) =>
      `"${title}" has moved in your calendar${calendar ? ` "${calendar}"` : ""}, from ${from} to ${to}.`,
    moving: (title: string, from: string, to: string) =>
      `"${title}" is still on ${from}, because your phone could not move it to ${to} yet. It does that once it can, and I will tell you.`,
    gone: (title: string, from: string) =>
      `"${title}" on ${from} has been taken out of your calendar.`,
    kept: (title: string, from: string) =>
      `"${title}" on ${from} is still in your calendar, because your phone could not take it out yet. It does that once it can, and I will tell you.`,
    failed: (title: string, from: string) =>
      `"${title}" on ${from} is still in your calendar, because it could not be changed. Please take it out yourself.`,
    entry: (title: string, from: string) => `"${title}" on ${from}`,
    missing:
      "The call changed an earlier appointment, but I found no entry for that in your calendar.",
    unclear: (maybe: string) =>
      `The old entry of the appointment that the call changed is still in your calendar, because it is not certain which one it is: ${maybe}. Please take it out yourself.`,
    left: (entries: string) =>
      `As long as the new time is not in your calendar, what was there before stays: ${entries}. Please take it out yourself once the new time is in.`,
    unread:
      "I could not read all of your calendar. If it has an old entry for the appointment that the call changed, that is still there, so please check.",
    unsure:
      "It is not certain that the call changed the earlier appointment, so its entry in your calendar is as it was. Please check it.",
  },
  /** An appointment that was asked for on a call that came in. */
  appointment: {
    saved: (at: string, calendar?: string) =>
      `The appointment on ${at} is in your calendar${calendar ? ` "${calendar}"` : ""}.`,
    unconfirmed: (at: string) =>
      `The appointment on ${at} was sent to your calendar, but the calendar has not confirmed it, so please check whether it is there.`,
    failed: (at: string) => `The appointment on ${at} could not be saved to your calendar.`,
    kept: (at: string) =>
      `The appointment on ${at} is not in your calendar yet, because your phone could not do it. It adds it once it can, and I will tell you.`,
    unsettled: (at: string) =>
      `An appointment on ${at} was not saved to your calendar, because what was said on the call does not settle it.`,
  },
  title: {
    outcome: {
      confirmed: "confirmed",
      partial: "partly settled",
      pending_callback: "they will call back",
      declined: "declined",
      unanswered: "unanswered",
      escalated: "needs your decision",
      uncertain: "please check",
      failed: "failed",
    } satisfies Record<PhoneErrandOutcomeClassification, string> as Record<
      PhoneErrandOutcomeClassification,
      string
    >,
    received: "information received",
    doubted: "went ahead, please check",
    calledBack: (venue: string) => `${venue} called back`,
    cancelled: "Cancelled",
    scheduled: "Scheduled for business hours",
    needsDecision: "Decision needed",
    noConfirmedAnswer: "No confirmed answer",
    nobodyAnswered: "Nobody answered",
    notCalled: "Not called",
    notCalledYet: "Not called yet",
    notConfirmed: "Call not confirmed",
    cutOff: "Call cut off",
  },
  /** For a locked screen, so none of these names anybody. */
  lockScreen: {
    waiting: "Waiting for venue callback",
    confirmed: "Phone errand confirmed",
    update: "Phone errand update ready",
    callbackConfirmed: "Callback received — errand confirmed",
    callback: "Callback update received",
    cancelled: "Phone errand cancelled",
    scheduled: "Phone errand scheduled for business hours",
    needsDecision: "Phone errand needs your decision",
    noConfirmedAnswer: "No confirmed answer from the venue",
    notCalled: "Phone errand was not called",
    cutOff: "Phone errand was cut off",
  },
  action: {
    open: "Open",
    yes: "Yes, proceed",
    no: "No, cancel",
    other: "Other instructions",
    correct: "Correct live instructions",
    callback: "Call back for status",
    cancel: "Cancel errand",
  },
  /** A question to the owner before a call or from one. The heading stands above it in the chat. */
  question: {
    heading: (venue: string | undefined, isUrgent: boolean) =>
      `${isUrgent ? "Urgent question" : "Question"} about ${venue ? `the call to ${venue}` : "a call"}:`,
    needsDecision: "This needs your decision.",
    howToGoOn: "Please confirm how to proceed.",
    venue: "the venue",
    checkNumber: (venue: string) => `The number for ${venue} needs verification.`,
    confirmNumber: (venue: string, numbers: string) =>
      `Please confirm the number for ${venue} before I call. The available details are unverified, out of date or conflicting: ${numbers}.`,
    foundNumber: (venue: string, goal: string, numbers: string) =>
      `Before calling ${venue} (${goal}), I found ${numbers} only in email, WhatsApp or a single web page, and nothing confirms it.`,
    dialNumber: (numbers: string) => `Should I dial ${numbers}?`,
    dialAndUsual: (numbers: string) =>
      `Should I dial ${numbers}, and what "the usual" order is there?`,
    dialAndOrder: (numbers: string, order: string) =>
      `Should I dial ${numbers} and order "${order}"?`,
    checkOrder: (venue: string) => `Please confirm the order for ${venue}.`,
    whatToOrder: (venue: string) =>
      `What should I order at ${venue}? I could not verify your current usual order.`,
    foundOrder: (venue: string, goal: string) =>
      `Before calling ${venue} (${goal}), I found the order only in email or WhatsApp receipts, and nothing confirms it.`,
    orderThat: (order: string) => `Should I order "${order}" and remember it as your usual?`,
    missing: (venue: string, goal: string) =>
      `Before calling ${venue} (${goal}), I could not find out everything I need.`,
    numberOf: (venue: string) => `the phone number for ${venue}`,
    whichNumber: (venue: string, numbers: string) =>
      `which phone number to dial for ${venue} (found conflicting numbers: ${numbers})`,
    usualAt: (venue: string) => `what "the usual" order is for ${venue}`,
    confirm: (details: readonly string[]) =>
      `Could you confirm ${details.join(" and ")} so I can place the call?`,
  },
  inbox: {
    cancelled: (answer: string) => `Errand cancelled per owner instruction: ${answer}`,
    scheduled: (at: string) => `Outside business hours; scheduled to dial at ${at}.`,
    scheduledItem: (at: string) => `Scheduled retry at ${at}`,
    decisionFor: (venue: string) => `Decision needed — ${venue}`,
    noConfirmedAnswer: (venue: string, goal: string) =>
      `No answer from ${venue} could be confirmed within the expected window for "${goal}". Needs review.`,
    noConfirmedAnswerItem: "No confirmed answer from the venue — check its call back or ask again",
    noConfirmedAnswerHeading: (venue: string) => `No confirmed answer — ${venue} (Needs review)`,
    noConfirmedAnswerNote:
      "No answer could be confirmed within the expected window. If the venue rang back, what it said is in that call.",
    nobodyAnswered: (venue: string, retries: number, goal: string) =>
      `No answer from ${venue} after ${retries} retries. Goal: ${goal}`,
    notPlacedYet: "Not placed yet.",
    lineAway: (since: string) => `The phone line has been away since ${since}.`,
    notInTime: "The phone could not place it in time.",
    plannedFor: (at: string) => `The call was planned for ${at}.`,
    stillGoesOut: "It still goes out when the phone and the venue can both be reached.",
    noVoice: (reason: string) => `I cannot speak at the moment. ${reason}`,
    goesOutWithVoice: "It still goes out once I can speak again and the venue can be reached.",
    stopped: "Overseer stopped before the call went out, so it was not placed.",
    planChanged: "The plan changed. Reassess the objective and dependencies before calling again.",
    phoneRefused: (error?: string) =>
      ["The phone could not place the call.", error].filter(Boolean).join(" "),
    noModel: (reason: string) =>
      `No call was placed, because the model for business calls cannot run. ${reason} You can choose another model in Settings, under Worker models.`,
    whyNoModel: {
      "no-access": (model: string) => `Overseer has no access to ${model} now.`,
      "no-effort": (model: string, effort = "") => `${model} has no "${effort}" effort.`,
      "no-fast-tier": (model: string) => `${model} takes no request for the fast tier.`,
      "credential-missing": (model: string) =>
        `The credential for ${model} is missing. Signing in to its provider again, or replacing its key, would fix it.`,
      "credential-expired": (model: string) =>
        `The credential for ${model} has expired. Signing in to its provider again, or replacing its key, would fix it.`,
      "credential-invalid": (model: string) =>
        `The credential for ${model} is not valid. Signing in to its provider again, or replacing its key, would fix it.`,
      unreachable: (model: string) =>
        `The provider of ${model} did not answer, so trying again later may work.`,
    } satisfies Record<ModelRefusal["why"], (model: string, effort?: string) => string>,
    neverConfirmed:
      "The phone never confirmed this call, so it may have been placed. Check before calling again.",
    preparingFailed: "Preparing the call failed, so it was not placed.",
    cutOffOnCall:
      "Overseer restarted during this call, so its outcome is unknown. The venue may have acted on it. Check with them before repeating the errand.",
    cutOffOnDial:
      "Overseer restarted while placing this call, so it is unknown whether the venue was reached. Check with them before repeating the errand.",
  },
  /** What the owner reads who has answered the question of a venue. */
  answered: {
    calling: (venue: string) => `I have your answer and am calling ${venue} now.`,
    callsAt: (venue: string, at: string) => `I have your answer and will call ${venue} at ${at}.`,
    callsWhenFree: (venue: string) =>
      `I have your answer and will call ${venue} as soon as the phone is free.`,
    unclear: "I have your answer, but it is not certain that the call went out.",
    title: "Call planned",
    lockScreen: "A call for your phone errand is planned",
    followup: (at: string) => `call planned (${at})`,
  },
  /** What the owner reads who answers a question after it closed. */
  late: {
    answered: (answer: string) => `You had already answered this: ${answer}.`,
    newer: "There is a newer question about this errand, so this answer was not used.",
    closed: "This question no longer waits for an answer, so yours was not used.",
    over: {
      confirmed: "This errand is already confirmed, so your answer was not used.",
      declined: "The venue has turned this errand down since then, so your answer was not used.",
      cancelled: "This errand was cancelled, so your answer was not used.",
      failed: "This errand has failed since then, so your answer was not used.",
    },
    passed: (venue: string, at: string) =>
      `This was about ${at}, which has passed. I did not call ${venue}, and the errand is closed.`,
    passesFirst: (venue: string, at: string, opens: string) =>
      `This was about ${at}, but ${venue} can only be called from ${opens}. I did not call, and the errand is closed.`,
  },
  /** What the owner reads when a decision from the conversation reaches an errand. */
  decision: {
    stillUnclear: "It is still unclear what stands at the venue.",
    notFound: "No phone errand has that id.",
    callInProgress: "A call for this errand is already in progress. Wait until it ends.",
    callStillActiveForStatus:
      "The venue call is still active. Wait until it ends to request a status call.",
    wrappingUp: "The last call is still wrapping up. Try again once it finishes.",
    alreadyScheduled: (venue: string, at: string) =>
      `A call to ${venue} is already planned for ${at}.`,
    updatedScheduled: (venue: string, at: string) =>
      `I updated the planned call to ${venue} (${at}) with your instructions.`,
    updatedRetry: (venue: string) =>
      `I updated the queued retry to ${venue} with your instructions.`,
    sentToLiveCall: (venue: string) => `I passed your answer on to the active call with ${venue}.`,
  },
  outcome: {
    and: (items: readonly string[]) => items.join(" and "),
    missing: {
      price: "price",
      "pickup time": "pickup time",
      "appointment date": "appointment date",
      "appointment time": "appointment time",
      "reference number": "reference number",
      "confirmation code": "confirmation code",
      "part number": "part number",
      minimum: "minimum",
      "advance notice": "advance notice",
    } satisfies Record<MissingAnswer, string> as Record<MissingAnswer, string>,
    awaiting: (missing: string, venue: string) => `Awaiting ${missing} from ${venue}`,
    awaitingAbout: (venue: string, goal: string) =>
      `Awaiting callback from ${venue} regarding: ${goal}`,
    needsOwner: "Owner decision needed to complete errand",
    stillMissing: (missing: string) => `Still missing: ${missing}`,
    partialOpen: (words: string) => `Partial confirmation — still open: ${words}`,
    partialFrom: (venue: string) => `Partial confirmation from ${venue}; review remaining details`,
    callAgain: "Decide whether to call again.",
    stillStands: (terms: string) => `What was agreed before still stands there: ${terms}`,
    nothingAgreed: NOTHING_AGREED,
    unchecked:
      "The result could not be checked, so it is unknown whether anything was settled. Ask the venue before repeating the errand.",
    unclear: (venue: string) =>
      `Call with ${venue} ended without clear venue confirmation — verify status before retrying or repeating any order`,
    agreedMissing: (missing: string) => `Action agreed, still missing ${missing}`,
    pleaseCheck: (doubts: string) => `Please check: ${doubts}.`,
    /** What the owner should look at when something went ahead that may not be what they allowed. */
    doubts: {
      time: "the day or time may be one that you had ruled out",
      cost: "a price, a deposit, a charge or a card guarantee may go beyond what you agreed to",
      extra: "something else that you did not ask for may have been booked or ordered too",
      subject:
        "it may be for somebody else, for another number of people, or not the thing that you asked for",
      permission: "it may be something that you had not allowed or wanted to be asked about first",
      standing: "it is not clear that they have really booked or ordered it",
      other: "something about it may not be as you asked for it",
    } satisfies Record<ErrandBeyond, string> as Record<ErrandBeyond, string>,
    outside:
      "The venue believes a commitment was made outside your instructions. Check before taking further action.",
    beyond:
      "The venue says this went ahead, possibly on terms you did not ask for. Check the details below before taking further action.",
    changed: "New terms require your decision. No agreement confirmed.",
    made: "The venue says this went ahead, but it could not be checked against your request. Compare the details before relying on it or repeating the errand.",
    possible:
      "A commitment cannot be ruled out. Verify with the venue before repeating the errand.",
    questionOpen: (question: string) => `The question from the call is still open: ${question}`,
    wentAhead: "The venue says that it went ahead.",
    confirmed: "The venue confirmed the requested action.",
    onlyAsked: "Information only. No new commitment.",
    venue: "Venue",
    assistant: "Assistant",
    venueDeclined: "Venue declined",
    quotes: (words: readonly string[]) => `“${words.join("” · “")}”`,
    nothingTranscribed: "Nothing the venue said was transcribed.",
    noTranscript: "The call connected, but there was no usable transcript to confirm the result.",
    mute: "They picked up, but I could not speak, so they heard nothing from me.",
    unheard:
      "Somebody came on the line, but I said nothing to them, so they heard nothing from me.",
    voicemail: "Reached voicemail; no live confirmation.",
    menu: (keys: number, notTaken: number) =>
      `I only reached a phone menu or a recording, and nobody came on the line.${keys ? ` I pressed ${keys === 1 ? "one key" : `${keys} keys`}.` : ""}${notTaken ? ` The menu did not accept what I pressed${notTaken > 1 ? ", and trying again did not help" : ""}.` : ""}`,
    lastHeard: (words: string) => `The last I heard: “${words}”`,
    endedWaiting: "The call ended while waiting for your decision.",
    promisedCallback: (words: string) => `Venue promised callback: ${words}`,
    performed: "I did what you asked on the phone.",
    notPerformed: "I couldn't complete the phone task as requested.",
    finished: "Call finished.",
    codes: "Codes they gave",
    codesToCheck: "Codes to check with them",
    codesTakenBack: "Codes they took back",
    totalFor: (price: string, people: number) => `${price} total for ${people}`,
    euroFor: (euro: string, people: number) => `€${euro} for ${people}`,
    minimumOpen: "minimum unconfirmed",
    noticeNeeded: "advance ordering required, timing unconfirmed",
    noticeOpen: "advance notice unconfirmed",
    reference: (code: string) => `ref ${code}`,
    part: (number: string) => `part ${number}`,
    each: (price: string) => `${price} per person`,
  },
  /** Its entry in the owner's Now.md. The headings there stay as they are. */
  followup: {
    awaiting: "awaiting venue callback",
    needed: (missing: string) => `still needed: ${missing}`,
    date: (date: string) => `date: ${date}`,
    time: (time: string) => `ETA/time: ${time}`,
    price: (price: string) => `price: ${price}`,
    review: (venue: string, reason: string, goal: string) => `${venue}: ${reason} — goal: ${goal}`,
    voicemail: "Reached voicemail",
    menu: "Only reached a phone menu",
    escalated: (question = "owner input needed") => `Escalated mid-call (${question})`,
    doubted: (terms = "review pending details") => `Went ahead, please check (${terms})`,
    partial: (terms = "review pending details") => `Partially confirmed (${terms})`,
    declined: "Venue declined",
    leftOpen: "Left open, nothing agreed",
    mute: "I could not speak on the call",
    unconfirmed: "Call could not be confirmed",
    noAnswerInTime: "No confirmed answer by the deadline",
    retriesUsed: "Retry limit reached",
    scheduled: (at: string) => `scheduled for business hours (${at})`,
    resolved: (note: string) => `Resolved: ${note}`,
    cancelled: "Cancelled by owner",
    closed: "Confirmed",
    closedOnCallback: "Confirmed on callback",
    declinedOnCallback: (notes: string) => `Declined on callback (${notes})`,
  },
};

export type ErrandTexts = typeof EN;

const ES: ErrandTexts = {
  decisionReply: {
    missing: "No encuentro la tarjeta.",
    already: "Ya se había guardado tu respuesta.",
    answered: "Ya has respondido a esta tarjeta.",
    newer: "Hay una versión más reciente de esta tarjeta.",
    expired: "Esta tarjeta ha caducado.",
    stale: "La tarjeta ha cambiado. Actualízala para responder.",
    noText: "Esta tarjeta no admite respuestas de texto libre.",
    other: "Si eliges «Otra», escribe qué quieres que haga.",
    finishing: "Estoy terminando la llamada. Vuelve a intentarlo cuando cuelgue.",
    active: "Sigo al teléfono. Espera a que termine para pedirme que llame a consultar cómo va.",
    choice: "Elige «Sí» para que vuelva a llamar o «No» para cancelar. No he llamado.",
    changed: "El encargo ha cambiado mientras tanto.",
  },
  report: {
    summary: "Resumen de la llamada",
    callback: "Han devuelto la llamada",
    goal: "Objetivo",
    number: "Número",
    reference: "Referencia",
    date: "Fecha",
    time: "Hora",
    price: "Precio",
    details: "Detalles",
    callbackWindow: "Cuándo llamarán",
    calledFrom: "Llamada desde",
    calendar: "Calendario",
    open: "Pendiente",
    notes: "Notas",
    saidYes: (offer) => `Dijiste que sí a: ${offer}`,
    ringsAgain: (at) =>
      `Al final no te viene bien, así que vuelvo a llamar para cambiarlo (${at}).`,
    unsaid: "No se dijo en la llamada. Lo miré o lo hice yo:",
    looked: "Lo que dice del calendario viene de haberlo mirado después de la llamada.",
    restInChat: "El resto está en el chat, en el informe de esta llamada.",
    wholeInInbox:
      "Lo que se dijo, con las correcciones que hubiera, está en la bandeja del teléfono.",
    wholeWithGoal:
      "Lo que se dijo, con las correcciones que hubiera, está en la llamada guardada con el objetivo.",
  },
  label: {
    received: "Información recibida",
    confirmed: "Confirmado",
    partial: "Confirmado en parte",
    pending_callback: "A la espera de que llamen",
    unanswered: "Sin respuesta",
    menu: "Solo un menú telefónico",
    escalated: "Necesita tu decisión",
    failed: "No salió bien",
    stillOpen: "Sigue pendiente",
    unchecked: "Acordado, detalles sin comprobar",
    uncertain: "Por comprobar",
    declined: "Rechazado",
    doubted: "Salió adelante, compruébalo",
  },
  noPickup: {
    no_answer: {
      label: "Nadie contestó",
      notes: "Sonó y nadie contestó.",
      followup: "Sonó y nadie contestó",
    },
    busy: {
      label: "Comunicaba",
      notes: "El número comunicaba.",
      followup: "El número comunicaba",
    },
    rejected: {
      label: "Llamada rechazada",
      notes: "Rechazaron la llamada sin contestar.",
      followup: "Rechazaron la llamada",
    },
    bad_number: {
      label: "Número no disponible",
      notes:
        "La red dice que no se puede llamar a este número. Puede que esté mal o que ya no exista.",
      followup: "No se puede llamar a ese número",
    },
    by_owner: {
      label: "Terminaste tú la llamada",
      notes:
        "Terminaste la llamada antes de que nadie contestara. No volveré a llamar si no me lo pides.",
      followup: "Terminaste la llamada antes de que contestaran",
    },
    no_sound: {
      label: "Se colgó por falta de sonido",
      notes:
        "El teléfono colgó antes de que contestaran, porque yo no tenía sonido en la llamada. Puede que alguien contestara justo entonces y no oyera nada. Mira ese teléfono antes de la próxima llamada desde él.",
      followup: "El teléfono colgó porque yo no tenía sonido en la llamada",
    },
    hung_up: {
      label: "Se colgó antes de que contestaran",
      notes: "La llamada se colgó desde este lado antes de que nadie contestara.",
      followup: "Se colgó desde este lado antes de que contestaran",
    },
    network_ended: {
      label: "No llegó a sonar",
      notes:
        "La llamada no llegó a establecerse: la red la cortó antes de que sonara allí. Puede que la SIM del teléfono desde el que salió no tenga saldo o no pueda llamar a este número. Es probable, pero no seguro. Otra llamada desde el mismo teléfono seguramente acabaría igual.",
      followup: "La red cortó la llamada antes de que sonara",
    },
    not_sent: {
      label: "No llegó a salir",
      notes:
        "La llamada no llegó a salir: el teléfono o su SIM no pudieron iniciarla. Puede que no tenga cobertura o que la SIM no pueda llamar.",
      followup: "El teléfono no pudo iniciar la llamada",
    },
    unknown: {
      label: "Sin respuesta",
      notes:
        "La llamada terminó antes de que nadie contestara. El teléfono no dijo por qué, así que no se sabe si llegó a sonar.",
      followup: "Nadie contestó",
    },
  },
  ended: {
    assistant: "Colgué yo.",
    other_side: "Colgaron ellos.",
    network: "La red cortó la llamada.",
    owner: "Terminaste tú la llamada. No volveré a llamar si no me lo pides.",
    overseer: "La llamada se terminó desde Overseer.",
    this_phone: "Se colgó en el teléfono desde el que salió.",
    voice: "Mi conexión de voz falló durante la llamada. Fue por nuestra parte, no por la suya.",
    unknown: "El teléfono no dijo quién terminó la llamada.",
  },
  calendar: {
    failed: "No se pudo guardar el evento.",
    kept: "Todavía no está guardado, porque tu teléfono no ha podido. Añadirá el evento en cuanto pueda, y te lo diré.",
    usable: (names) => `Tu teléfono puede escribir en estos calendarios: ${names}.`,
    looking: "Todavía estoy mirando si está, y te lo diré.",
    unfinished:
      "No pude terminar de mirar tu calendario después de la llamada, así que comprueba si está.",
    unseen: "Nadie lo ha mirado desde que terminó la llamada.",
    missing: "No se guardó ningún evento. Añádelo tú si lo quieres.",
    unknown: "Se empezó a guardar, pero no se sabe si quedó guardado. Mira el calendario.",
    earlier: "Ya había un evento guardado para este encargo.",
    saved: "Evento guardado.",
    savedFor: (slot, calendar) =>
      `Evento guardado${calendar ? ` en «${calendar}»` : ""} para el ${slot}.`,
    unconfirmed: "La reserva en sí no está confirmada, así que mira si el evento debe quedarse.",
    checkTime: "Comprueba que la hora sigue siendo la misma.",
    endEstimated: "Nadie dijo cuándo termina, así que la hora de fin es una estimación.",
    unchecked: "No se ha comprobado con lo que se dijo en la llamada.",
  },
  earlierEntry: {
    moved: (title, from, to, calendar) =>
      `«${title}» ha cambiado de hora en tu calendario${calendar ? ` «${calendar}»` : ""}: antes, ${from}; ahora, ${to}.`,
    moving: (title, from, to) =>
      `«${title}» sigue el ${from}, porque tu teléfono aún no ha podido pasarlo a este momento: ${to}. Lo hará en cuanto pueda, y te lo diré.`,
    gone: (title, from) => `«${title}», del ${from}, ya no está en tu calendario.`,
    kept: (title, from) =>
      `«${title}», del ${from}, sigue en tu calendario, porque tu teléfono aún no ha podido quitarlo. Lo hará en cuanto pueda, y te lo diré.`,
    failed: (title, from) =>
      `«${title}», del ${from}, sigue en tu calendario, porque no se ha podido cambiar. Quítalo tú, por favor.`,
    entry: (title, from) => `«${title}», del ${from}`,
    missing:
      "La llamada ha cambiado una cita anterior, pero no he encontrado nada de ella en tu calendario.",
    unclear: (maybe) =>
      `Lo que tenías apuntado de la cita que ha cambiado la llamada sigue en tu calendario, porque no es seguro cuál es: ${maybe}. Quítalo tú, por favor.`,
    left: (entries) =>
      `Mientras la nueva hora no esté en tu calendario, sigue ahí lo de antes: ${entries}. Quítalo tú, por favor, cuando la nueva ya esté.`,
    unread:
      "No he podido leer todo tu calendario. Si tenías apuntada la cita que ha cambiado la llamada, sigue ahí a la hora de antes, así que compruébalo, por favor.",
    unsure:
      "No es seguro que la llamada haya cambiado la cita anterior, así que en tu calendario sigue como estaba. Compruébalo, por favor.",
  },
  appointment: {
    saved: (at, calendar) =>
      `La cita del ${at} está en tu calendario${calendar ? ` «${calendar}»` : ""}.`,
    unconfirmed: (at) =>
      `La cita del ${at} se envió a tu calendario, pero el calendario no lo ha confirmado, así que comprueba si está.`,
    failed: (at) => `La cita del ${at} no se ha podido guardar en tu calendario.`,
    kept: (at) =>
      `La cita del ${at} todavía no está en tu calendario, porque tu teléfono no ha podido. La añadirá en cuanto pueda, y te lo diré.`,
    unsettled: (at) =>
      `No se ha guardado en tu calendario una cita del ${at}, porque lo que se dijo en la llamada no la deja cerrada.`,
  },
  title: {
    outcome: {
      confirmed: "confirmado",
      partial: "confirmado en parte",
      pending_callback: "a la espera de que llamen",
      declined: "rechazado",
      unanswered: "sin respuesta",
      escalated: "necesita tu decisión",
      uncertain: "por comprobar",
      failed: "no salió bien",
    },
    received: "información recibida",
    doubted: "salió adelante, compruébalo",
    calledBack: (venue) => `${venue} ha devuelto la llamada`,
    cancelled: "Cancelado",
    scheduled: "Programado para el horario de apertura",
    needsDecision: "Necesita tu decisión",
    noConfirmedAnswer: "Sin respuesta confirmada",
    nobodyAnswered: "Nadie contestó",
    notCalled: "No se ha llamado",
    notCalledYet: "Aún no se ha llamado",
    notConfirmed: "Llamada sin confirmar",
    cutOff: "Llamada interrumpida",
  },
  lockScreen: {
    waiting: "A la espera de que devuelvan la llamada",
    confirmed: "Encargo telefónico confirmado",
    update: "Hay novedades de un encargo telefónico",
    callbackConfirmed: "Han devuelto la llamada — encargo confirmado",
    callback: "Han devuelto la llamada",
    cancelled: "Encargo telefónico cancelado",
    scheduled: "Encargo telefónico programado para el horario de apertura",
    needsDecision: "Un encargo telefónico necesita tu decisión",
    noConfirmedAnswer: "Sin respuesta confirmada del local",
    notCalled: "No se hizo la llamada de un encargo",
    cutOff: "Un encargo telefónico se interrumpió",
  },
  action: {
    open: "Abrir",
    yes: "Sí, adelante",
    no: "No, cancela",
    other: "Otras instrucciones",
    correct: "Corregir las instrucciones",
    callback: "Llamar para saber cómo va",
    cancel: "Cancelar el encargo",
  },
  question: {
    heading: (venue, isUrgent) =>
      `${isUrgent ? "Pregunta urgente" : "Pregunta"} sobre ${venue ? `la llamada a ${venue}` : "una llamada"}:`,
    needsDecision: "Esto necesita tu decisión.",
    howToGoOn: "Dime cómo sigo.",
    venue: "ese local",
    checkNumber: (venue) => `Hay que comprobar el número de ${venue}.`,
    confirmNumber: (venue, numbers) =>
      `Confírmame el número de ${venue} antes de que llame. Lo que hay está sin comprobar, anticuado o se contradice: ${numbers}.`,
    foundNumber: (venue, goal, numbers) =>
      `Antes de llamar a ${venue} (${goal}): solo he encontrado ${numbers} en correos, WhatsApp o una única página web, y nada lo confirma.`,
    dialNumber: (numbers) => `¿Llamo al ${numbers}?`,
    dialAndUsual: (numbers) => `¿Llamo al ${numbers}? ¿Y qué es «lo de siempre» allí?`,
    dialAndOrder: (numbers, order) => `¿Llamo al ${numbers} y pido «${order}»?`,
    checkOrder: (venue) => `Confírmame el pedido de ${venue}.`,
    whatToOrder: (venue) =>
      `¿Qué pido en ${venue}? No he podido comprobar qué es ahora lo de siempre.`,
    foundOrder: (venue, goal) =>
      `Antes de llamar a ${venue} (${goal}): el pedido solo aparece en recibos de correo o WhatsApp, y nada lo confirma.`,
    orderThat: (order) => `¿Pido «${order}» y lo recuerdo como lo de siempre?`,
    missing: (venue, goal) =>
      `Antes de llamar a ${venue} (${goal}): no he podido averiguar todo lo que necesito.`,
    numberOf: (venue) => `el teléfono de ${venue}`,
    whichNumber: (venue, numbers) =>
      `a qué número de ${venue} llamo (he encontrado varios que no coinciden: ${numbers})`,
    usualAt: (venue) => `qué es «lo de siempre» en ${venue}`,
    confirm: (details) => `¿Me confirmas ${details.join(" y ")} para que pueda llamar?`,
  },
  inbox: {
    cancelled: (answer) => `Encargo cancelado como pediste: ${answer}`,
    scheduled: (at) => `Está cerrado ahora. La llamada queda programada para el ${at}.`,
    scheduledItem: (at) => `Llamada programada: ${at}`,
    decisionFor: (venue) => `Necesita tu decisión — ${venue}`,
    noConfirmedAnswer: (venue, goal) =>
      `No se pudo confirmar ninguna respuesta de ${venue} en el plazo esperado para «${goal}». Revísalo.`,
    noConfirmedAnswerItem:
      "Sin respuesta confirmada del local — mira si llamaron o vuelve a preguntar",
    noConfirmedAnswerHeading: (venue) => `Sin respuesta confirmada — ${venue} (por revisar)`,
    noConfirmedAnswerNote:
      "No se pudo confirmar ninguna respuesta en el plazo esperado. Si el local llamó, lo que dijo está en esa llamada.",
    nobodyAnswered: (venue, retries, goal) =>
      `${venue} no contestó. Reintentos: ${retries}. Objetivo: ${goal}`,
    notPlacedYet: "Aún no se ha llamado.",
    lineAway: (since) => `La línea de teléfono no está disponible desde el ${since}.`,
    notInTime: "El teléfono no pudo hacer la llamada a tiempo.",
    plannedFor: (at) => `La llamada estaba prevista para el ${at}.`,
    stillGoesOut: "Se hará cuando el teléfono esté disponible y el local abierto.",
    noVoice: (reason) => `Ahora mismo no puedo hablar. ${reason}`,
    goesOutWithVoice: "Se hará cuando pueda volver a hablar y el local esté abierto.",
    stopped: "Overseer se detuvo antes de que saliera la llamada, así que no se hizo.",
    planChanged:
      "El plan ha cambiado. Hay que revisar el objetivo y de qué depende antes de volver a llamar.",
    phoneRefused: (error) =>
      `El teléfono no pudo hacer la llamada.${error ? ` Respondió: «${error}».` : ""}`,
    noModel: (reason) =>
      `No se ha llamado porque el modelo para llamar a los negocios no puede usarse. ${reason} Puedes elegir otro en los ajustes, en «Worker models».`,
    whyNoModel: {
      "no-access": (model) => `Overseer no tiene acceso a ${model} ahora mismo.`,
      "no-effort": (model, effort) => `${model} no tiene el nivel de esfuerzo «${effort}».`,
      "no-fast-tier": (model) => `${model} no admite el modo rápido.`,
      "credential-missing": (model) =>
        `Falta la credencial de ${model}. Se arregla volviendo a iniciar sesión en su proveedor o cambiando la clave.`,
      "credential-expired": (model) =>
        `La credencial de ${model} ha caducado. Se arregla volviendo a iniciar sesión en su proveedor o cambiando la clave.`,
      "credential-invalid": (model) =>
        `La credencial de ${model} no es válida. Se arregla volviendo a iniciar sesión en su proveedor o cambiando la clave.`,
      unreachable: (model) =>
        `El proveedor de ${model} no respondió. Puede que funcione más tarde.`,
    },
    neverConfirmed:
      "El teléfono no llegó a confirmar esta llamada, así que puede que se hiciera. Compruébalo antes de volver a llamar.",
    preparingFailed: "Falló la preparación de la llamada, así que no se hizo.",
    cutOffOnCall:
      "Overseer se reinició durante esta llamada, así que no se sabe cómo acabó. Puede que el local ya haya hecho algo. Pregúntales antes de repetir el encargo.",
    cutOffOnDial:
      "Overseer se reinició mientras hacía esta llamada, así que no se sabe si llegó a contactar con el local. Pregúntales antes de repetir el encargo.",
  },
  answered: {
    calling: (venue) => `Tengo tu respuesta y estoy llamando a ${venue}.`,
    callsAt: (venue, at) => `Tengo tu respuesta y llamaré a ${venue} el ${at}.`,
    callsWhenFree: (venue) =>
      `Tengo tu respuesta y llamaré a ${venue} en cuanto el teléfono esté libre.`,
    unclear: "Tengo tu respuesta, pero no es seguro que la llamada haya salido.",
    title: "Llamada programada",
    lockScreen: "Hay una llamada programada para tu encargo telefónico",
    followup: (at) => `llamada programada (${at})`,
  },
  late: {
    answered: (answer) => `Ya habías respondido a esto: ${answer}.`,
    newer:
      "Hay una pregunta más reciente sobre este encargo, así que esta respuesta no ha contado.",
    closed: "Esta pregunta ya no espera respuesta, así que la tuya no ha contado.",
    over: {
      confirmed: "Este encargo ya está confirmado, así que tu respuesta no ha contado.",
      declined: "El local ya ha rechazado este encargo, así que tu respuesta no ha contado.",
      cancelled: "Este encargo se canceló, así que tu respuesta no ha contado.",
      failed: "Este encargo ya no salió adelante, así que tu respuesta no ha contado.",
    },
    passed: (venue, at) =>
      `Esto era para el ${at}, y ya ha pasado. No he llamado a ${venue} y el encargo queda cerrado.`,
    passesFirst: (venue, at, opens) =>
      `Esto era para el ${at}, pero a ${venue} no se le puede llamar hasta el ${opens}. No he llamado y el encargo queda cerrado.`,
  },
  decision: {
    stillUnclear: "Sigue sin saberse cómo quedó en el local.",
    notFound: "No hay ningún encargo telefónico con ese identificador.",
    callInProgress: "Ya hay una llamada en curso para este encargo. Espera a que termine.",
    callStillActiveForStatus:
      "La llamada con el local sigue activa. Espera a que termine para pedir que consulten el estado.",
    wrappingUp: "La última llamada aún se está cerrando. Vuelve a intentarlo cuando termine.",
    alreadyScheduled: (venue, at) => `Ya hay una llamada programada a ${venue} para el ${at}.`,
    updatedScheduled: (venue, at) =>
      `He actualizado la llamada programada a ${venue} (${at}) con tus indicaciones.`,
    updatedRetry: (venue) => `He actualizado el reintento en cola a ${venue} con tus indicaciones.`,
    sentToLiveCall: (venue) => `He pasado tu respuesta a la llamada en curso con ${venue}.`,
  },
  outcome: {
    and: (items) =>
      items.length > 1 ? `${items.slice(0, -1).join(", ")} y ${items.at(-1)}` : (items[0] ?? ""),
    missing: {
      price: "el precio",
      "pickup time": "la hora de recogida",
      "appointment date": "la fecha de la cita",
      "appointment time": "la hora de la cita",
      "reference number": "el número de referencia",
      "confirmation code": "el código de confirmación",
      "part number": "el número de pieza",
      minimum: "el mínimo",
      "advance notice": "la antelación",
    },
    awaiting: (missing, venue) => `A la espera de que ${venue} confirme ${missing}`,
    awaitingAbout: (venue, goal) => `A la espera de que ${venue} llame. Objetivo: ${goal}`,
    needsOwner: "Hace falta tu decisión para terminar el encargo",
    stillMissing: (missing) => `Falta confirmar ${missing}`,
    partialOpen: (words) => `Confirmado en parte. Sigue pendiente: ${words}`,
    partialFrom: (venue) => `${venue} lo confirmó en parte. Revisa lo que queda`,
    callAgain: "Decide si hay que volver a llamar.",
    stillStands: (terms) => `Lo que se acordó antes sigue en pie allí: ${terms}`,
    nothingAgreed: NADA_ACORDADO,
    unchecked:
      "No se pudo comprobar el resultado, así que no se sabe si quedó algo cerrado. Pregunta al local antes de repetir el encargo.",
    unclear: (venue) =>
      `La llamada con ${venue} acabó sin una confirmación clara. Comprueba cómo quedó antes de volver a llamar o repetir un pedido`,
    agreedMissing: (missing) => `Está acordado, pero falta saber ${missing}`,
    pleaseCheck: (doubts) => `Compruébalo: ${doubts}.`,
    doubts: {
      time: "puede que el día o la hora sean de los que habías descartado",
      cost: "puede que un precio, una señal, un cargo o una garantía con tarjeta vaya más allá de lo que aceptaste",
      extra: "puede que también se haya reservado o pedido algo que no habías encargado",
      subject:
        "puede que sea para otra persona, para otro número de personas o que no sea lo que pediste",
      permission:
        "puede que sea algo que no habías permitido o que querías que te consultara antes",
      standing: "no está claro que de verdad lo hayan reservado o pedido",
      other: "puede que algo no sea como lo pediste",
    },
    outside:
      "El local cree que se acordó algo fuera de tus instrucciones. Compruébalo antes de hacer nada más.",
    beyond:
      "El local dice que salió adelante, quizá en condiciones que no pediste. Mira los detalles de abajo antes de hacer nada más.",
    changed:
      "Las condiciones son otras y hace falta tu decisión. No hay ningún acuerdo confirmado.",
    made: "El local dice que salió adelante, pero no se pudo comprobar con lo que pediste. Compara los detalles antes de darlo por hecho o de repetir el encargo.",
    possible:
      "No se puede descartar que quedara algo acordado. Compruébalo con el local antes de repetir el encargo.",
    questionOpen: (question) => `La pregunta de la llamada sigue pendiente: ${question}`,
    wentAhead: "El local dice que salió adelante.",
    confirmed: "El local confirmó lo que se pedía.",
    onlyAsked: "Solo consulté, sin ningún compromiso nuevo.",
    venue: "Local",
    assistant: "Asistente",
    venueDeclined: "El local dijo que no",
    quotes: (words) => `«${words.join("» · «")}»`,
    nothingTranscribed: "No se transcribió nada de lo que dijo el local.",
    noTranscript:
      "La llamada se estableció, pero no hay una transcripción que sirva para confirmar el resultado.",
    mute: "Contestaron, pero no pude hablar, así que no oyeron nada de mí.",
    unheard: "Se puso alguien, pero no le dije nada, así que no oyó nada de mí.",
    voicemail: "Saltó el buzón de voz. Nadie lo confirmó en persona.",
    menu: (keys, notTaken) =>
      `Solo llegué a un menú telefónico o una grabación, y no se puso nadie.${keys ? ` Pulsé ${keys === 1 ? "una tecla" : `${keys} teclas`}.` : ""}${notTaken ? ` El menú no aceptó lo que pulsé${notTaken > 1 ? ", y volver a intentarlo no sirvió" : ""}.` : ""}`,
    lastHeard: (words) => `Lo último que oí: «${words}»`,
    endedWaiting: "La llamada terminó mientras se esperaba tu decisión.",
    promisedCallback: (words) => `El local dijo que llamaría: ${words}`,
    performed: "Hice lo que me pediste en la llamada.",
    notPerformed: "No pude completar la gestión como me pediste.",
    finished: "La llamada terminó.",
    codes: "Códigos que dieron",
    codesToCheck: "Códigos por comprobar",
    codesTakenBack: "Códigos que corrigieron",
    totalFor: (price, people) => `${price} en total para ${people}`,
    euroFor: (euro, people) => `${euro} € para ${people}`,
    minimumOpen: "no pude confirmar el mínimo",
    noticeNeeded: "requiere encargo previo, pero no pude confirmar con cuánta antelación",
    noticeOpen: "no pude confirmar la antelación",
    reference: (code) => `ref. ${code}`,
    part: (number) => `pieza ${number}`,
    each: (price) => `${price} por persona`,
  },
  followup: {
    awaiting: "a la espera de que el local llame",
    needed: (missing) => `falta saber ${missing}`,
    date: (date) => `fecha: ${date}`,
    time: (time) => `hora: ${time}`,
    price: (price) => `precio: ${price}`,
    review: (venue, reason, goal) => `${venue}: ${reason} — objetivo: ${goal}`,
    voicemail: "Saltó el buzón de voz",
    menu: "Solo llegué a un menú telefónico",
    escalated: (question = "hace falta tu decisión") =>
      `Quedó pendiente durante la llamada (${question})`,
    doubted: (terms = "revisa los detalles") => `Salió adelante, compruébalo (${terms})`,
    partial: (terms = "revisa lo que falta") => `Confirmado en parte (${terms})`,
    declined: "El local dijo que no",
    leftOpen: "Quedó abierto, sin nada acordado",
    mute: "No pude hablar en la llamada",
    unconfirmed: "No se pudo confirmar el resultado de la llamada",
    noAnswerInTime: "Sin respuesta confirmada en el plazo esperado",
    retriesUsed: "No quedan más reintentos",
    scheduled: (at) => `llamada programada para el horario de apertura (${at})`,
    resolved: (note) => `Cerrado: ${note}`,
    cancelled: "Cancelado como pediste",
    closed: "Confirmado",
    closedOnCallback: "Confirmado cuando llamaron",
    declinedOnCallback: (notes) => `Dijeron que no cuando llamaron (${notes})`,
  },
};

const IT: ErrandTexts = {
  decisionReply: {
    missing: "Non trovo la scheda.",
    already: "La tua risposta era già stata registrata.",
    answered: "Hai già risposto a questa scheda.",
    newer: "C’è una versione più recente di questa scheda.",
    expired: "Questa scheda è scaduta.",
    stale: "La scheda è cambiata. Aggiornala per rispondere.",
    noText: "Questa scheda non accetta risposte libere.",
    other: "Se scegli «Altro», scrivi cosa vuoi che faccia.",
    finishing: "Sto chiudendo la chiamata. Riprova quando ho finito.",
    active:
      "Sono ancora al telefono. Aspetta che finisca prima di chiedermi di richiamare per avere aggiornamenti.",
    choice: "Scegli «Sì» per farmi richiamare o «No» per annullare. Non ho chiamato.",
    changed: "Nel frattempo l’incarico è cambiato.",
  },
  report: {
    summary: "Resoconto della chiamata",
    callback: "Hanno richiamato",
    goal: "Obiettivo",
    number: "Numero",
    reference: "Riferimento",
    date: "Data",
    time: "Ora",
    price: "Prezzo",
    details: "Dettagli",
    callbackWindow: "Quando richiameranno",
    calledFrom: "Chiamata da",
    calendar: "Calendario",
    open: "In sospeso",
    notes: "Note",
    saidYes: (offer) => `Hai detto di sì a questa proposta: ${offer}`,
    ringsAgain: (at) => `Alla fine non ti va bene, quindi richiamo per cambiare (${at}).`,
    unsaid: "Non è emerso al telefono. Ecco cosa ho controllato o fatto io:",
    looked: "Le informazioni sul calendario vengono da un controllo dopo la telefonata.",
    restInChat: "Trovi il resto in chat, nel resoconto di questa chiamata.",
    wholeInInbox: "Nella posta del telefono trovi la conversazione con le eventuali correzioni.",
    wholeWithGoal:
      "Trovi la conversazione con le eventuali correzioni nella chiamata salvata insieme all’obiettivo.",
  },
  label: {
    received: "Informazioni ricevute",
    confirmed: "Confermato",
    partial: "Confermato in parte",
    pending_callback: "In attesa che richiamino",
    unanswered: "Nessuna risposta",
    menu: "Solo un menu telefonico",
    escalated: "Serve una tua decisione",
    failed: "Non è andata a buon fine",
    stillOpen: "Ancora in sospeso",
    unchecked: "Accordo raggiunto, dettagli da verificare",
    uncertain: "Da verificare",
    declined: "Rifiutato",
    doubted: "È andata a buon fine, controlla",
  },
  noPickup: {
    no_answer: {
      label: "Non ha risposto nessuno",
      notes: "Ha squillato senza risposta.",
      followup: "Ha squillato senza risposta",
    },
    busy: {
      label: "Occupato",
      notes: "Il numero era occupato.",
      followup: "Il numero era occupato",
    },
    rejected: {
      label: "Chiamata rifiutata",
      notes: "Hanno rifiutato la chiamata senza rispondere.",
      followup: "Hanno rifiutato la chiamata",
    },
    bad_number: {
      label: "Numero non disponibile",
      notes:
        "Secondo la rete non è possibile chiamare questo numero. Potrebbe essere sbagliato o non esistere più.",
      followup: "Non è possibile chiamare quel numero",
    },
    by_owner: {
      label: "Hai riagganciato tu",
      notes: "Hai riagganciato prima che qualcuno rispondesse. Richiamo solo se me lo chiedi.",
      followup: "Hai riagganciato prima che rispondessero",
    },
    no_sound: {
      label: "Chiamata interrotta per mancanza di audio",
      notes:
        "Il telefono ha riagganciato prima della risposta perché non avevo l’audio. Qualcuno potrebbe aver risposto proprio in quel momento senza sentire nulla. Controlla quel telefono prima di usarlo per un’altra chiamata.",
      followup: "Il telefono ha riagganciato perché non avevo l’audio",
    },
    hung_up: {
      label: "Chiamata chiusa prima della risposta",
      notes: "La chiamata è stata chiusa da parte nostra prima che qualcuno rispondesse.",
      followup: "Abbiamo riagganciato da questa parte prima della risposta",
    },
    network_ended: {
      label: "Non ha nemmeno squillato",
      notes:
        "La rete ha interrotto la chiamata prima che il telefono squillasse dall’altra parte. È probabile, ma non certo, che la SIM usata per chiamare sia senza credito o non possa chiamare quel numero. Riprovando dallo stesso telefono probabilmente succederebbe lo stesso.",
      followup: "La rete ha interrotto la chiamata prima dello squillo",
    },
    not_sent: {
      label: "Chiamata non partita",
      notes:
        "La chiamata non è partita. Il telefono o la SIM non sono riusciti ad avviarla. Potrebbe mancare il segnale o la SIM potrebbe non essere abilitata alle chiamate.",
      followup: "Il telefono non è riuscito ad avviare la chiamata",
    },
    unknown: {
      label: "Nessuna risposta",
      notes:
        "La chiamata è finita prima della risposta. Il telefono non ha indicato il motivo, quindi non so se abbia squillato.",
      followup: "Non ha risposto nessuno",
    },
  },
  ended: {
    assistant: "Ho riagganciato io.",
    other_side: "Hanno riagganciato loro.",
    network: "La rete ha interrotto la chiamata.",
    owner: "Hai riagganciato tu. Richiamo solo se me lo chiedi.",
    overseer: "La chiamata è stata chiusa da Overseer.",
    this_phone: "La chiamata è stata chiusa dal telefono da cui era partita.",
    voice:
      "Durante la telefonata ho perso il collegamento audio. Il problema era dalla nostra parte.",
    unknown: "Il telefono non ha indicato chi ha riagganciato.",
  },
  calendar: {
    failed: "Non è stato possibile salvare l’evento.",
    kept: "Non è ancora salvato, perché il tuo telefono non ha potuto farlo. Aggiungerà l’evento appena può, e te lo dirò.",
    usable: (names) => `Il tuo telefono può scrivere in questi calendari: ${names}.`,
    looking: "Sto ancora controllando se c’è. Ti farò sapere.",
    unfinished:
      "Dopo la chiamata non sono riuscita a finire il controllo del calendario. Guarda se c’è.",
    unseen: "Nessuno ha controllato dopo la chiamata.",
    missing: "Non è stato salvato nessun evento. Se vuoi, aggiungilo tu.",
    unknown:
      "Il salvataggio è iniziato, ma non so se sia andato a buon fine. Controlla il calendario.",
    earlier: "C’era già un evento salvato per questo incarico.",
    saved: "Evento salvato.",
    savedFor: (slot, calendar) =>
      `Evento salvato${calendar ? ` in «${calendar}»` : ""} per ${slot}.`,
    unconfirmed: "La prenotazione non è confermata. Controlla se è il caso di tenere l’evento.",
    checkTime: "Controlla che l’orario sia ancora quello.",
    endEstimated: "Nessuno ha detto quando finisce, quindi l’ora di fine è indicativa.",
    unchecked: "Non è stato verificato rispetto a quanto detto al telefono.",
  },
  earlierEntry: {
    moved: (title, from, to, calendar) =>
      `«${title}» è stato spostato nel tuo calendario${calendar ? ` «${calendar}»` : ""}. Prima: ${from}. Adesso: ${to}.`,
    moving: (title, from, to) =>
      `«${title}» è ancora com’era (${from}), perché il tuo telefono non ha ancora potuto spostarlo a: ${to}. Lo farà appena può, e te lo dirò.`,
    gone: (title, from) => `«${title}» (${from}) è stato tolto dal tuo calendario.`,
    kept: (title, from) =>
      `«${title}» (${from}) è ancora nel tuo calendario, perché il tuo telefono non ha ancora potuto toglierlo. Lo farà appena può, e te lo dirò.`,
    failed: (title, from) =>
      `«${title}» (${from}) è ancora nel tuo calendario, perché non è stato possibile modificarlo. Toglilo tu, per favore.`,
    entry: (title, from) => `«${title}» (${from})`,
    missing:
      "La telefonata ha cambiato un appuntamento che avevi, ma nel tuo calendario non l’ho trovato.",
    unclear: (maybe) =>
      `Quello che avevi segnato per l’appuntamento cambiato dalla telefonata è ancora nel tuo calendario, perché non è certo quale sia: ${maybe}. Toglilo tu, per favore.`,
    left: (entries) =>
      `Finché il nuovo orario non è nel tuo calendario, resta quello che c’era prima: ${entries}. Toglilo tu, per favore, quando il nuovo ci sarà.`,
    unread:
      "Non ho potuto leggere tutto il tuo calendario. Se avevi segnato l’appuntamento cambiato dalla telefonata, è ancora lì all’orario di prima, quindi controlla, per favore.",
    unsure:
      "Non è certo che la telefonata abbia cambiato l’appuntamento che avevi, quindi nel tuo calendario è rimasto com’era. Controlla, per favore.",
  },
  appointment: {
    saved: (at, calendar) =>
      `L’appuntamento di ${at} è nel tuo calendario${calendar ? ` «${calendar}»` : ""}.`,
    unconfirmed: (at) =>
      `Ho inviato l’appuntamento di ${at} al tuo calendario, ma non ho ricevuto conferma. Controlla se c’è.`,
    failed: (at) => `Non sono riuscita a salvare l’appuntamento di ${at} nel tuo calendario.`,
    kept: (at) =>
      `L’appuntamento di ${at} non è ancora nel tuo calendario, perché il tuo telefono non ha potuto. Lo aggiungerà appena può, e te lo dirò.`,
    unsettled: (at) =>
      `Non ho salvato l’appuntamento di ${at} nel tuo calendario perché dalla telefonata non risulta confermato.`,
  },
  title: {
    outcome: {
      confirmed: "confermato",
      partial: "confermato in parte",
      pending_callback: "in attesa che richiamino",
      declined: "rifiutato",
      unanswered: "nessuna risposta",
      escalated: "serve una tua decisione",
      uncertain: "da verificare",
      failed: "non è andata a buon fine",
    },
    received: "informazioni ricevute",
    doubted: "è andata a buon fine, controlla",
    calledBack: (venue) => `${venue} ha richiamato`,
    cancelled: "Annullato",
    scheduled: "Chiamata programmata per l’orario di apertura",
    needsDecision: "Serve una tua decisione",
    noConfirmedAnswer: "Nessuna risposta confermata",
    nobodyAnswered: "Non ha risposto nessuno",
    notCalled: "Chiamata non effettuata",
    notCalledYet: "Chiamata non ancora effettuata",
    notConfirmed: "Chiamata da verificare",
    cutOff: "Chiamata interrotta",
  },
  lockScreen: {
    waiting: "In attesa che richiamino",
    confirmed: "Incarico telefonico confermato",
    update: "Novità su un incarico telefonico",
    callbackConfirmed: "Hanno richiamato e confermato",
    callback: "Hanno richiamato",
    cancelled: "Incarico telefonico annullato",
    scheduled: "Chiamata programmata per l’orario di apertura",
    needsDecision: "Per una telefonata serve una tua decisione",
    noConfirmedAnswer: "Nessuna risposta confermata dal locale",
    notCalled: "Chiamata prevista ma non effettuata",
    cutOff: "Incarico telefonico interrotto",
  },
  action: {
    open: "Apri",
    yes: "Sì, procedi",
    no: "No, annulla",
    other: "Altre istruzioni",
    correct: "Correggi le istruzioni",
    callback: "Chiama per sapere a che punto sono",
    cancel: "Annulla l’incarico",
  },
  question: {
    heading: (venue, urgent) =>
      `${urgent ? "Domanda urgente" : "Domanda"} sulla telefonata${venue ? ` a ${venue}` : ""}:`,
    needsDecision: "Qui devi decidere tu.",
    howToGoOn: "Come vuoi che proceda?",
    venue: "il locale",
    checkNumber: (venue) => `C’è da verificare il numero di ${venue}.`,
    confirmNumber: (venue, numbers) =>
      `Mi confermi il numero di ${venue} prima che chiami? Ho trovato informazioni incerte, datate o discordanti: ${numbers}.`,
    foundNumber: (venue, goal, numbers) =>
      `Prima di chiamare ${venue} (${goal}), ho cercato il numero. Ho trovato ${numbers} solo nelle email, su WhatsApp o su un’unica pagina web, senza altre conferme.`,
    dialNumber: (numbers) => `Chiamo il ${numbers}?`,
    dialAndUsual: (numbers) => `Chiamo il ${numbers}? E lì cosa prendi di solito?`,
    dialAndOrder: (numbers, order) => `Chiamo il ${numbers} e ordino «${order}»?`,
    checkOrder: (venue) => `Mi confermi cosa vuoi ordinare da ${venue}?`,
    whatToOrder: (venue) =>
      `Cosa ti ordino da ${venue}? Non ho potuto verificare il tuo ordine abituale.`,
    foundOrder: (venue, goal) =>
      `Prima di chiamare ${venue} (${goal}), ho trovato l’ordine solo nelle ricevute arrivate per email o su WhatsApp, senza altre conferme.`,
    orderThat: (order) => `Ordino «${order}» e me lo segno come il tuo solito?`,
    missing: (venue, goal) => `Per chiamare ${venue} (${goal}) mi manca ancora qualche dettaglio.`,
    numberOf: (venue) => `il numero di telefono di ${venue}`,
    whichNumber: (venue, numbers) =>
      `quale numero chiamare per ${venue} (ne ho trovati diversi: ${numbers})`,
    usualAt: (venue) => `cosa prendi di solito da ${venue}`,
    confirm: (details) => `Mi confermi ${details.join(" e ")} così posso chiamare?`,
  },
  inbox: {
    cancelled: (answer) => `Ho annullato l’incarico come mi hai chiesto: ${answer}`,
    scheduled: (at) => `Ora è chiuso. Ho programmato la chiamata per ${at}.`,
    scheduledItem: (at) => `Chiamata programmata: ${at}`,
    decisionFor: (venue) => `Serve una tua decisione — ${venue}`,
    noConfirmedAnswer: (venue, goal) =>
      `Non ho potuto confermare una risposta da ${venue} nei tempi previsti per «${goal}». Controlla.`,
    noConfirmedAnswerItem:
      "Nessuna risposta confermata dal locale. Controlla se hanno chiamato o chiedi di nuovo",
    noConfirmedAnswerHeading: (venue) => `Nessuna risposta confermata — ${venue} (da verificare)`,
    noConfirmedAnswerNote:
      "Nessuna risposta confermata nei tempi previsti. Se il locale ha chiamato, trovi quello che ha detto nella telefonata.",
    nobodyAnswered: (venue, retries, goal) =>
      `${venue} non ha risposto. Nuovi tentativi: ${retries}. Obiettivo: ${goal}`,
    notPlacedYet: "Non ho ancora chiamato.",
    lineAway: (since) => `La linea telefonica non è disponibile da ${since}.`,
    notInTime: "Il telefono non è riuscito a chiamare in tempo.",
    plannedFor: (at) => `La chiamata era prevista per ${at}.`,
    stillGoesOut: "La chiamata partirà quando il telefono sarà disponibile e il locale aperto.",
    noVoice: (reason) => `Adesso non posso parlare. ${reason}`,
    goesOutWithVoice: "La chiamata partirà quando potrò di nuovo parlare e il locale sarà aperto.",
    stopped: "Overseer si è fermato prima che partisse la chiamata. Non ho chiamato.",
    planChanged:
      "Il piano è cambiato. Prima di richiamare bisogna rivedere l’obiettivo e ciò da cui dipende.",
    phoneRefused: (error) =>
      `Il telefono non è riuscito a chiamare.${error ? ` Ha risposto: «${error}».` : ""}`,
    noModel: (reason) =>
      `La chiamata non è partita perché il modello che chiama i locali non è disponibile. ${reason} Puoi sceglierne un altro nelle impostazioni, alla voce «Worker models».`,
    whyNoModel: {
      "no-access": (model) => `Al momento Overseer non ha accesso a ${model}.`,
      "no-effort": (model, effort) =>
        `${model} non prevede il livello di ragionamento «${effort}».`,
      "no-fast-tier": (model) => `${model} non supporta la modalità veloce.`,
      "credential-missing": (model) =>
        `Manca la credenziale per ${model}. Accedi di nuovo al servizio o cambia la chiave.`,
      "credential-expired": (model) =>
        `La credenziale per ${model} è scaduta. Accedi di nuovo al servizio o cambia la chiave.`,
      "credential-invalid": (model) =>
        `La credenziale per ${model} non è valida. Accedi di nuovo al servizio o cambia la chiave.`,
      unreachable: (model) =>
        `Il fornitore di ${model} non ha risposto. Potrebbe funzionare più tardi.`,
    },
    neverConfirmed:
      "Il telefono non ha confermato la chiamata, ma potrebbe essere partita. Controlla prima di richiamare.",
    preparingFailed: "La preparazione della chiamata non è riuscita. Non ho chiamato.",
    cutOffOnCall:
      "Overseer si è riavviato durante la chiamata. Non si sa com’è finita e il locale potrebbe aver già fatto qualcosa. Chiedi a loro prima di ripetere la richiesta.",
    cutOffOnDial:
      "Overseer si è riavviato mentre chiamavo. Non so se la chiamata sia arrivata al locale. Chiedi a loro prima di ripetere la richiesta.",
  },
  answered: {
    calling: (venue) => `Ho la tua risposta e sto chiamando ${venue}.`,
    callsAt: (venue, at) => `Ho la tua risposta e chiamerò ${venue} ${at}.`,
    callsWhenFree: (venue) =>
      `Ho la tua risposta e chiamerò ${venue} appena si libera il telefono.`,
    unclear: "Ho la tua risposta, ma non so se la chiamata sia partita.",
    title: "Chiamata programmata",
    lockScreen: "C’è una chiamata programmata per il tuo incarico",
    followup: (at) => `chiamata programmata (${at})`,
  },
  late: {
    answered: (answer) => `Avevi già risposto: ${answer}.`,
    newer:
      "C’è una domanda più recente su questo incarico, quindi questa risposta non è stata presa in considerazione.",
    closed:
      "La domanda non è più aperta, quindi la tua risposta non è stata presa in considerazione.",
    over: {
      confirmed:
        "L’incarico è già confermato, quindi la tua risposta non è stata presa in considerazione.",
      declined:
        "Il locale ha già rifiutato, quindi la tua risposta non è stata presa in considerazione.",
      cancelled:
        "L’incarico è stato annullato, quindi la tua risposta non è stata presa in considerazione.",
      failed:
        "L’incarico non è andato a buon fine, quindi la tua risposta non è stata presa in considerazione.",
    },
    passed: (venue, at) =>
      `Era per ${at}, ma ormai è troppo tardi. Non ho chiamato ${venue} e l’incarico è chiuso.`,
    passesFirst: (venue, at, opens) =>
      `Era per ${at}, ma non si può chiamare ${venue} prima di ${opens}. Non ho chiamato e l’incarico è chiuso.`,
  },
  decision: {
    stillUnclear: "Non è ancora chiaro che cosa sia stato concordato con il locale.",
    notFound: "Non trovo nessun incarico telefonico con questo identificativo.",
    callInProgress: "C’è già una chiamata in corso per questo incarico. Aspetta che finisca.",
    callStillActiveForStatus:
      "Sono ancora al telefono con il locale. Aspetta che finisca la chiamata prima di chiedermi di richiamare per avere aggiornamenti.",
    wrappingUp: "Sto finendo di chiudere l’ultima chiamata. Riprova tra un attimo.",
    alreadyScheduled: (venue, at) => `Ho già in programma di chiamare ${venue} ${at}.`,
    updatedScheduled: (venue, at) =>
      `Ho aggiornato le istruzioni per la chiamata a ${venue} (${at}).`,
    updatedRetry: (venue) =>
      `Terrò conto delle tue indicazioni quando riproverò a chiamare ${venue}.`,
    sentToLiveCall: (venue) => `Ho trasmesso la tua risposta durante la chiamata con ${venue}.`,
  },
  outcome: {
    and: (items) =>
      items.length > 1 ? `${items.slice(0, -1).join(", ")} e ${items.at(-1)}` : (items[0] ?? ""),
    missing: {
      price: "il prezzo",
      "pickup time": "l’ora del ritiro",
      "appointment date": "la data dell’appuntamento",
      "appointment time": "l’ora dell’appuntamento",
      "reference number": "il numero di riferimento",
      "confirmation code": "il codice di conferma",
      "part number": "il numero del pezzo",
      minimum: "il minimo",
      "advance notice": "il preavviso",
    },
    awaiting: (missing, venue) => `In attesa che ${venue} confermi ${missing}`,
    awaitingAbout: (venue, goal) => `In attesa che ${venue} richiami. Obiettivo: ${goal}`,
    needsOwner: "Per finire l’incarico serve una tua decisione",
    stillMissing: (missing) => `Da confermare: ${missing}`,
    partialOpen: (words) => `Confermato in parte. Resta in sospeso: ${words}`,
    partialFrom: (venue) => `${venue} ha confermato solo in parte. Controlla cosa manca`,
    callAgain: "Decidi se richiamare.",
    stillStands: (terms) => `Per loro resta valido l’accordo precedente: ${terms}`,
    nothingAgreed: "In questa telefonata non è stato concordato, prenotato o ordinato nulla.",
    unchecked:
      "Non sono riuscita a verificare l’esito, quindi non so se ci sia un accordo. Chiedi al locale prima di ripetere la richiesta.",
    unclear: (venue) =>
      `La chiamata con ${venue} è finita senza una conferma chiara. Controlla com’è andata prima di richiamare o ripetere un ordine`,
    agreedMissing: (missing) => `L’accordo c’è, ma manca un dato: ${missing}`,
    pleaseCheck: (doubts) => `Controlla: ${doubts}.`,
    doubts: {
      time: "il giorno o l’ora potrebbero essere fra quelli che avevi escluso",
      cost: "un prezzo, una caparra, un addebito o una garanzia sulla carta potrebbero superare quanto avevi accettato",
      extra: "potrebbero aver prenotato o ordinato anche qualcosa che non avevi chiesto",
      subject:
        "potrebbe essere per un’altra persona, per un numero diverso di persone o qualcosa di diverso da ciò che avevi chiesto",
      permission:
        "potrebbe essere qualcosa che non avevi autorizzato o per cui volevi che ti chiedessi prima",
      standing: "non è chiaro se abbiano davvero registrato la prenotazione o l’ordine",
      other: "qualcosa potrebbe essere diverso da come l’avevi chiesto",
    },
    outside:
      "Al locale risulta un accordo che va oltre le tue istruzioni. Controlla prima di fare altro.",
    beyond:
      "Al locale risulta che sia andata a buon fine, forse a condizioni diverse da quelle richieste. Controlla i dettagli qui sotto prima di fare altro.",
    changed:
      "Le condizioni sono cambiate e serve una tua decisione. Non c’è nessun accordo confermato.",
    made: "Al locale risulta che sia andata a buon fine, ma non ho potuto confrontare l’esito con la tua richiesta. Controlla i dettagli prima di darlo per certo o di ripetere la richiesta.",
    possible:
      "Potrebbe esserci già un accordo. Verifica con il locale prima di ripetere la richiesta.",
    questionOpen: (question) => `La domanda della telefonata è ancora aperta: ${question}`,
    wentAhead: "Al locale risulta che sia andata a buon fine.",
    confirmed: "Il locale ha confermato quanto richiesto.",
    onlyAsked: "Ho solo chiesto informazioni, senza prendere nuovi impegni.",
    venue: "Locale",
    assistant: "Assistente",
    venueDeclined: "Il locale ha detto di no",
    quotes: (words) => `«${words.join("» · «")}»`,
    nothingTranscribed: "Non è stato trascritto nulla di quello che ha detto il locale.",
    noTranscript:
      "La chiamata è partita, ma manca una trascrizione che permetta di verificarne l’esito.",
    mute: "Hanno risposto, ma non potevo parlare e non mi hanno sentita.",
    unheard: "Ha risposto qualcuno, ma non ho detto nulla e non mi ha sentita.",
    voicemail: "È partita la segreteria. Nessuno ha confermato di persona.",
    menu: (keys, notTaken) =>
      `Ho sentito solo un menu telefonico o una registrazione. Non ha risposto nessuno.${keys ? ` Ho premuto ${keys === 1 ? "un tasto" : `${keys} tasti`}.` : ""}${notTaken ? ` Il menu non ha accettato la selezione${notTaken > 1 ? " e riprovare non è servito" : ""}.` : ""}`,
    lastHeard: (words) => `L’ultima cosa che ho sentito: «${words}»`,
    endedWaiting: "La chiamata è finita in attesa di una tua decisione.",
    promisedCallback: (words) => `Il locale ha detto che avrebbe richiamato: ${words}`,
    performed: "Ho fatto quello che mi hai chiesto al telefono.",
    notPerformed: "Non sono riuscita a fare quello che mi avevi chiesto al telefono.",
    finished: "La chiamata è finita.",
    codes: "Codici comunicati",
    codesToCheck: "Codici da verificare",
    codesTakenBack: "Codici corretti da loro",
    totalFor: (price, people) => `${price} in tutto per ${people}`,
    euroFor: (euro, people) => `${euro} € per ${people}`,
    minimumOpen: "non ho potuto confermare il minimo",
    noticeNeeded: "serve un ordine anticipato, ma non ho potuto confermare con quanto preavviso",
    noticeOpen: "non ho potuto confermare il preavviso",
    reference: (code) => `rif. ${code}`,
    part: (number) => `pezzo ${number}`,
    each: (price) => `${price} a persona`,
  },
  followup: {
    awaiting: "in attesa che il locale richiami",
    needed: (missing) => `manca un dato: ${missing}`,
    date: (date) => `data: ${date}`,
    time: (time) => `ora: ${time}`,
    price: (price) => `prezzo: ${price}`,
    review: (venue, reason, goal) => `${venue}: ${reason} — obiettivo: ${goal}`,
    voicemail: "È partita la segreteria",
    menu: "Ho raggiunto solo un menu telefonico",
    escalated: (question = "serve una tua decisione") =>
      `È rimasto in sospeso durante la telefonata (${question})`,
    doubted: (terms = "controlla i dettagli") => `È andata a buon fine, controlla (${terms})`,
    partial: (terms = "controlla cosa manca") => `Confermato in parte (${terms})`,
    declined: "Il locale ha detto di no",
    leftOpen: "Questione aperta, nessun accordo",
    mute: "Non ho potuto parlare durante la chiamata",
    unconfirmed: "Non ho potuto confermare l’esito della chiamata",
    noAnswerInTime: "Nessuna risposta confermata nei tempi previsti",
    retriesUsed: "Tentativi esauriti",
    scheduled: (at) => `chiamata programmata per l’orario di apertura (${at})`,
    resolved: (note) => `Risolto: ${note}`,
    cancelled: "Annullato come mi hai chiesto",
    closed: "Confermato",
    closedOnCallback: "Confermato quando hanno richiamato",
    declinedOnCallback: (notes) => `Hanno detto di no quando hanno richiamato (${notes})`,
  },
};

const ERRAND_TEXTS = defineLocaleCatalog<ErrandTexts>({ en: EN, "es-ES": ES, "it-IT": IT });

/** By the owner's language, which is not always that of the call. */
export const errandTexts = (locale?: VoiceLocale | null): ErrandTexts =>
  forLocale(ERRAND_TEXTS, locale);
