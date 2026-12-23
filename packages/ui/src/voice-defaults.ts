import type {
  DefaultSettingsRecord,
  SettingsCapabilities,
  VoiceSettings,
} from "@overseer/protocol";
import { brainSelection, withBrainSelection, type BrainSelection } from "./operator-picker.ts";

/** Each part of the defaults that saves, fails and conflicts on its own. */
export const DEFAULTS_FIELDS = ["persona", "model", "pacing", "brain"] as const;
export type DefaultsField = (typeof DEFAULTS_FIELDS)[number];

type Realtime = VoiceSettings["realtime"];
export type DefaultsValues = {
  /** A voice belongs to its persona, so the two are saved together. */
  persona: { persona: string; voice?: string };
  model: Realtime["model"];
  pacing: NonNullable<Realtime["speech_eagerness"]>;
  brain: BrainSelection;
};

type Lens<Value> = {
  read(settings: VoiceSettings): Value;
  write(settings: VoiceSettings, value: Value): VoiceSettings;
};

function lenses(capabilities: () => SettingsCapabilities): {
  [Field in DefaultsField]: Lens<DefaultsValues[Field]>;
} {
  return {
    persona: {
      read: ({ persona_id, realtime }) => ({ persona: persona_id, voice: realtime.voice }),
      write(settings, { persona, voice }) {
        const { voice: _previous, ...realtime } = settings.realtime;
        return {
          ...settings,
          persona_id: persona,
          realtime: { ...realtime, ...(voice && { voice }) },
        };
      },
    },
    model: {
      read: ({ realtime }) => realtime.model,
      write: (settings, model) => ({ ...settings, realtime: { ...settings.realtime, model } }),
    },
    pacing: {
      read: ({ realtime }) =>
        realtime.speech_eagerness ?? capabilities().realtime.speech_eagerness.default,
      write(settings, pacing) {
        const { speech_eagerness: _previous, ...realtime } = settings.realtime;
        const isDefault = pacing === capabilities().realtime.speech_eagerness.default;
        return {
          ...settings,
          realtime: { ...realtime, ...(!isDefault && { speech_eagerness: pacing }) },
        };
      },
    },
    brain: {
      read: ({ operator }) => brainSelection(operator, capabilities()),
      write: (settings, selection) => ({
        ...settings,
        operator: withBrainSelection(settings.operator, selection, capabilities()),
      }),
    },
  };
}

export type DefaultsWriteResult =
  | { kind: "saved"; record: DefaultSettingsRecord }
  /** Another client saved first. `current` is what the service holds now, when it said. */
  | { kind: "conflict"; current?: DefaultSettingsRecord }
  /** The service answered and changed nothing. */
  | { kind: "refused"; reason: string }
  /** No usable answer, so the change may or may not have been saved. */
  | { kind: "unknown"; reason: string };

export type DefaultsFieldState =
  | { state: "saving" }
  | { state: "failed"; reason: string }
  /** Neither saved nor ruled out, because the service could not be read again. */
  | { state: "unconfirmed"; reason: string }
  /** Another client changed this field after it was picked here. */
  | { state: "conflict" };

export type DefaultsView = {
  /** What the service last confirmed. */
  saved: DefaultSettingsRecord;
  /** `saved` with every pick that is still saving or needs attention. Only controls show this. */
  picked: VoiceSettings;
  fields: Partial<Record<DefaultsField, DefaultsFieldState>>;
  /** Whether a pick has been saved since the last refresh. */
  justSaved: boolean;
};

type Edit = {
  /** The saved value this pick was made against. */
  base: string;
  /** Picks not saved yet, oldest first. Each builds on the last, and the last one is wanted. */
  values: never[];
  /** Values sent at the saved revision whose outcome is not known. */
  sent: Set<string>;
  /** Set once the service refuses the last pick, so a new pick replaces it. */
  refused?: boolean;
  status: DefaultsFieldState;
};

/** Each conflict means another client made progress, so only a constant stream reaches this. */
const MAX_CONFLICTS = 5;

/**
 * Saves each default as soon as it is picked. Reads and writes run one at a time, and every write
 * starts from the newest saved settings with only the picked field changed. A field that another
 * client changed meanwhile is never overwritten without asking.
 */
export function createVoiceDefaults(io: {
  read(): Promise<DefaultSettingsRecord>;
  write(request: {
    expectedRevision: number;
    settings: VoiceSettings;
  }): Promise<DefaultsWriteResult>;
  capabilities(): SettingsCapabilities;
  /** Runs when the saved settings change, whichever client changed them. */
  onSaved?(record: DefaultSettingsRecord, previous: DefaultSettingsRecord): void;
}) {
  const lens = lenses(io.capabilities) as unknown as Record<DefaultsField, Lens<never>>;
  const edits = new Map<DefaultsField, Edit>();
  const listeners = new Set<() => void>();
  let saved: DefaultSettingsRecord | undefined;
  let justSaved = false;
  let flushing = false;
  let queue: Promise<unknown> = Promise.resolve();

  const notify = () => listeners.forEach((listener) => listener());
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  const valueOf = (field: DefaultsField, settings: VoiceSettings) =>
    JSON.stringify(lens[field].read(settings));
  const apply = (field: DefaultsField, edit: Edit, settings: VoiceSettings) =>
    edit.values.reduce((next, value) => lens[field].write(next, value), settings);

  /** Takes the service's latest record and settles or flags each pick it affects. */
  function adopt(record: DefaultSettingsRecord) {
    const previous = saved;
    const advanced = record.revision !== previous?.revision;
    saved = record;
    for (const [field, edit] of edits) {
      const now = valueOf(field, record.settings);
      const wanted = valueOf(field, apply(field, edit, record.settings));
      // At the same revision, a request with no answer could still land after this read.
      if (now === wanted && (advanced || !edit.sent.size)) {
        edits.delete(field);
        justSaved = true;
        continue;
      }
      if (edit.sent.has(now)) edit.base = now;
      else if (now !== edit.base && now !== wanted) edit.status = { state: "conflict" };
      if (advanced) edit.sent.clear();
    }
    if (previous && JSON.stringify(previous.settings) !== JSON.stringify(record.settings))
      io.onSaved?.(record, previous);
  }

  async function save(field: DefaultsField, edit: Edit) {
    for (let conflicts = 0; ; conflicts++) {
      const { revision, settings: before } = saved!;
      const count = edit.values.length;
      const settings = apply(field, edit, before);
      edit.sent.add(valueOf(field, settings));
      const result = await io
        .write({ expectedRevision: revision, settings })
        .catch((error: unknown): DefaultsWriteResult => ({
          kind: "unknown",
          reason: error instanceof Error ? error.message : "The request failed.",
        }));

      if (result.kind === "saved") {
        edit.values.splice(0, count);
        edit.sent.clear();
        edit.base = valueOf(field, result.record.settings);
        if (!edit.values.length) edits.delete(field);
        justSaved = true;
        adopt(result.record);
        return;
      }

      const newerPick = () => edit.values.length > count;
      if (result.kind === "refused") {
        edit.sent.delete(valueOf(field, settings));
        if (newerPick()) edit.values.splice(0, count);
        else {
          edit.refused = true;
          edit.status = { state: "failed", reason: result.reason };
        }
        return;
      }

      const current =
        (result.kind === "conflict" && result.current) || (await io.read().catch(() => undefined));
      if (current) adopt(current);
      if (edits.get(field) !== edit || edit.status.state !== "saving") return;
      if (result.kind === "conflict" && current && conflicts < MAX_CONFLICTS) continue;
      if (newerPick()) return;
      if (result.kind === "unknown")
        edit.status = { state: current ? "failed" : "unconfirmed", reason: result.reason };
      else
        edit.status = {
          state: "failed",
          reason: current
            ? "Settings keep changing on another device."
            : "Settings changed on another device and could not be read again.",
        };
      return;
    }
  }

  const nextToSave = () => [...edits].find(([, edit]) => edit.status.state === "saving");
  function flush() {
    notify();
    if (flushing) return;
    flushing = true;
    void serial(async () => {
      try {
        for (let entry = nextToSave(); entry; entry = nextToSave()) {
          await save(...entry);
          notify();
        }
      } finally {
        flushing = false;
      }
    });
  }

  const refresh = (): Promise<DefaultSettingsRecord> =>
    serial(async () => {
      const record = await io.read();
      justSaved = false;
      adopt(record);
      notify();
      return record;
    });

  return {
    view(): DefaultsView | undefined {
      if (!saved) return undefined;
      return {
        saved,
        picked: [...edits].reduce(
          (next, [field, edit]) => apply(field, edit, next),
          saved.settings,
        ),
        fields: Object.fromEntries([...edits].map(([field, { status }]) => [field, status])),
        justSaved,
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Reads the saved settings after any write in progress, keeping picks that are not saved. */
    refresh,
    pick<Field extends DefaultsField>(field: Field, value: DefaultsValues[Field]) {
      if (!saved) return;
      const now = valueOf(field, saved.settings);
      let edit = edits.get(field);
      if (!edit)
        edits.set(
          field,
          (edit = { base: now, values: [], sent: new Set(), status: { state: "saving" } }),
        );
      else if (edit.refused || edit.status.state === "conflict") {
        edit.values = [];
        edit.base = now;
      }
      edit.refused = false;
      edit.values.push(value as never);
      edit.status = { state: "saving" };
      const wanted = valueOf(field, apply(field, edit, saved.settings));
      if (wanted === now && !edit.sent.size) {
        edits.delete(field);
        return notify();
      }
      flush();
    },
    /** Sends a pick again. After a conflict this replaces the other client's value. */
    retry(field: DefaultsField) {
      const edit = edits.get(field);
      if (!saved || !edit || edit.status.state === "saving") return;
      if (edit.status.state === "conflict") edit.base = valueOf(field, saved.settings);
      edit.refused = false;
      edit.status = { state: "saving" };
      flush();
    },
    /** Drops a pick that was not saved, and reads again in case it was. */
    discard(field: DefaultsField) {
      if (edits.get(field)?.status.state === "saving" || !edits.delete(field)) return;
      notify();
      void refresh().catch(() => {});
    },
    /** Resolves once every pick made so far is saved or needs attention. Never rejects. */
    async settled(): Promise<void> {
      // A background refresh alone must never hold up a new call.
      if (flushing) await queue;
    },
  };
}
export type VoiceDefaults = ReturnType<typeof createVoiceDefaults>;

/** The open conversation's own identity, which a change to the defaults never touches. */
export type ScopeSession = {
  sessionId: string;
  personaId: string;
  personaName: string;
  voice?: string;
};

/** Labels for "In this call" and "Next session". */
export type SettingsScope = {
  session?: ScopeSession;
  /** Only confirmed settings. `unsaved` lists the fields with a pick that is not in here. */
  next?: {
    personaId: string;
    personaName: string;
    voice?: string;
    voiceModel: string;
    pacing: string;
    brain?: string;
    brainSpeed?: string;
    effort?: string;
  };
  unsaved: DefaultsField[];
};

const voiceLabel = (persona: SettingsCapabilities["personas"][number] | undefined, id?: string) =>
  (id ? persona?.voices?.find((voice) => voice.id === id) : persona?.voices?.[0])?.label;

export function settingsScope(
  view: DefaultsView | undefined,
  capabilities: SettingsCapabilities | undefined,
  open?: { sessionId: string; persona: { id: string; displayName: string }; voice?: string },
): SettingsScope {
  const personaOf = (id: string) => capabilities?.personas.find((persona) => persona.id === id);
  const session = open && {
    sessionId: open.sessionId,
    personaId: open.persona.id,
    personaName: open.persona.displayName,
    // A saved chat may not say which voice it uses, so none is guessed.
    voice: open.voice && voiceLabel(personaOf(open.persona.id), open.voice),
  };
  if (!view || !capabilities) return { session, unsaved: [] };

  const { persona_id, realtime, operator } = view.saved.settings;
  const persona = personaOf(persona_id);
  const { model, speed, effort } = brainSelection(operator, capabilities);
  const pacing = realtime.speech_eagerness ?? capabilities.realtime.speech_eagerness.default;
  return {
    session,
    next: {
      personaId: persona_id,
      personaName: persona?.displayName ?? persona_id,
      voice: voiceLabel(persona, realtime.voice),
      voiceModel:
        capabilities.realtime.models.find(({ id }) => id === realtime.model)?.label ??
        realtime.model,
      pacing:
        capabilities.realtime.speech_eagerness.options.find(({ id }) => id === pacing)?.label ??
        pacing,
      brain: (capabilities.brains?.find((brain) => brain.model === model) ?? capabilities.brain)
        ?.model_label,
      brainSpeed: speed,
      effort,
    },
    unsaved: DEFAULTS_FIELDS.filter((field) => view.fields[field]),
  };
}

/**
 * Holds the current scope for whichever surface draws it. `get` keeps the same object until
 * something changes, so it also works as a `useSyncExternalStore` snapshot.
 */
function createScopeFeed() {
  let current: SettingsScope = { unsaved: [] };
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: SettingsScope) {
      if (JSON.stringify(next) === JSON.stringify(current)) return;
      current = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
export const settingsScopeFeed = createScopeFeed();
