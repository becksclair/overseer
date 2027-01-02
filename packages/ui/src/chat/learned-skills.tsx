import {
  learnedSkillsSchema,
  type LearnedSkill,
  type LearnedSkillChange,
  type LearnedSkills,
  type VoiceLocale,
} from "@overseer/protocol";
import { useState } from "react";
import { Button } from "../button.tsx";
import { ChatMarkdown } from "./markdown.tsx";
import { useSettingRefresh } from "./setting-refresh.ts";

export type LearnedSkillsApi = {
  learnedSkills(): Promise<unknown>;
  changeLearnedSkill(change: LearnedSkillChange): Promise<unknown>;
  language(): VoiceLocale | undefined;
  openThread(link: string): void | Promise<void>;
};

const en = {
  title: "What I’ve learned",
  about:
    "These are ways of doing things that I worked out or that you showed me. You can read, correct or set aside any of them here, or just tell me.",
  none: "Nothing yet. When I find out how something is done, it will be here.",
  unused: "Not used yet",
  used: (times: number, last: string) =>
    `Used ${times === 1 ? "once" : `${times} times`}, last ${last}`,
  changed: (day: string) => `Written ${day}`,
  edit: "Edit",
  aside: "Set aside",
  back: "Bring back",
  asideTitle: "Set aside",
  name: "Title",
  what: "What it’s for",
  how: "How it’s done",
  save: "Save",
  cancel: "Cancel",
  stale:
    "This skill changed in the meantime. Nothing was saved. Close the editor to see it as it is now.",
  "too-long": "This is longer than I can read at once. Nothing was saved. Please shorten it.",
  unreadable: "I couldn’t read the skill like this, so nothing was saved.",
  failed: "I can’t tell whether that was saved. Check the list before you try again.",
  offline: "Can’t load the skills right now.",
};
const texts: Record<VoiceLocale, typeof en> = {
  en,
  "es-ES": {
    title: "Lo que he aprendido",
    about:
      "Son formas de hacer las cosas que he descubierto o que me has enseñado. Aquí puedes leerlas, corregirlas o apartarlas, o simplemente decírmelo.",
    none: "Todavía nada. Cuando descubra cómo se hace algo, aparecerá aquí.",
    unused: "Sin usar todavía",
    used: (times, last) =>
      `Usada ${times === 1 ? "una vez" : `${times} veces`}, la última el ${last}`,
    changed: (day) => `Escrita el ${day}`,
    edit: "Editar",
    aside: "Apartar",
    back: "Recuperar",
    asideTitle: "Apartadas",
    name: "Título",
    what: "Para qué sirve",
    how: "Cómo se hace",
    save: "Guardar",
    cancel: "Cancelar",
    stale:
      "Esta habilidad ha cambiado mientras tanto. No se ha guardado nada. Cierra el editor para verla como está ahora.",
    "too-long": "Es más largo de lo que puedo leer de una vez. No se ha guardado nada. Acórtalo.",
    unreadable: "No podría leer la habilidad así, por eso no se ha guardado nada.",
    failed: "No sé si se ha guardado. Mira la lista antes de volver a intentarlo.",
    offline: "Ahora no puedo cargar las habilidades.",
  },
  "it-IT": {
    title: "Cosa ho imparato",
    about:
      "Sono modi di fare le cose che ho scoperto o che mi hai mostrato. Qui puoi leggerli, correggerli o metterli da parte, oppure dirmelo e basta.",
    none: "Ancora niente. Quando scoprirò come si fa qualcosa, lo troverai qui.",
    unused: "Non ancora usata",
    used: (times, last) =>
      `Usata ${times === 1 ? "una volta" : `${times} volte`}, l’ultima il ${last}`,
    changed: (day) => `Scritta il ${day}`,
    edit: "Modifica",
    aside: "Metti da parte",
    back: "Riprendi",
    asideTitle: "Messe da parte",
    name: "Titolo",
    what: "A cosa serve",
    how: "Come si fa",
    save: "Salva",
    cancel: "Annulla",
    stale:
      "Questa competenza è cambiata nel frattempo. Non è stato salvato nulla. Chiudi l’editor per vederla com’è ora.",
    "too-long":
      "È più lungo di quanto riesca a leggere in una volta. Non è stato salvato nulla. Accorcialo.",
    unreadable: "Così non riuscirei a leggere la competenza, quindi non è stato salvato nulla.",
    failed: "Non so se è stato salvato. Controlla l’elenco prima di riprovare.",
    offline: "Ora non riesco a caricare le competenze.",
  },
};

type Draft = Pick<LearnedSkill, "name" | "version" | "title" | "description" | "procedure">;

/** What she taught herself: to read, to correct, and to set aside or bring back. */
export function LearnedSkillsSetting({ api }: { api: LearnedSkillsApi }) {
  const [skills, setSkills] = useState<LearnedSkill[]>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<LearnedSkills["refused"] | "failed" | "offline">();
  const locale = api.language() ?? "en";
  const t = texts[locale];

  useSettingRefresh(
    "memory",
    api,
    busy,
    async () => learnedSkillsSchema.parse(await api.learnedSkills()),
    (saved) => {
      setSkills(saved.skills);
      setProblem((was) => (was === "offline" ? undefined : was));
    },
    () => setProblem((was) => was ?? "offline"),
  );

  async function change(wanted: LearnedSkillChange) {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const saved = learnedSkillsSchema.parse(await api.changeLearnedSkill(wanted));
      setSkills(saved.skills);
      setProblem(saved.refused);
      if (!saved.refused) setDraft(undefined);
    } catch {
      setProblem("failed");
    } finally {
      setBusy(false);
    }
  }

  function open(next?: Draft) {
    setProblem(undefined);
    setDraft(next);
  }

  const day = (at: string) => new Date(at).toLocaleDateString(locale, { dateStyle: "medium" });
  const field = (key: "title" | "description" | "procedure", label: string, rows: number) => (
    <label>
      {label}
      <textarea
        rows={rows}
        required
        value={draft![key]}
        disabled={busy}
        onChange={(event) => setDraft({ ...draft!, [key]: event.currentTarget.value })}
      />
    </label>
  );

  function row(skill: LearnedSkill) {
    const { name, version, title, description, procedure, uses, lastUsedAt, isSetAside } = skill;
    return (
      <details key={name}>
        <summary>
          <span>{title}</span>
          <small>
            {uses && lastUsedAt ? t.used(uses, day(lastUsedAt)) : t.unused} ·{" "}
            {t.changed(day(skill.changedAt))}
          </small>
        </summary>
        {draft?.name === name ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void change({ action: "edit", ...draft });
            }}
          >
            {field("title", t.name, 1)}
            {field("description", t.what, 3)}
            {field("procedure", t.how, 14)}
            <div className="learned-skills__actions">
              <Button type="submit" disabled={busy}>
                {t.save}
              </Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => open()}>
                {t.cancel}
              </Button>
            </div>
          </form>
        ) : (
          <>
            <p>{description}</p>
            <ChatMarkdown
              row={{ role: "assistant", text: procedure }}
              options={{ openLink: (link) => void api.openThread(link) }}
            />
            <div className="learned-skills__actions">
              {isSetAside ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void change({ action: "bring-back", name })}
                >
                  {t.back}
                </Button>
              ) : (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => open({ name, version, title, description, procedure })}
                  >
                    {t.edit}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void change({ action: "set-aside", name, version })}
                  >
                    {t.aside}
                  </Button>
                </>
              )}
            </div>
          </>
        )}
      </details>
    );
  }

  const active = skills?.filter((each) => !each.isSetAside) ?? [];
  const aside = skills?.filter((each) => each.isSetAside) ?? [];
  return (
    <section className="learned-skills" aria-label={t.title} lang={locale}>
      <h3>{t.title}</h3>
      <p className="chat-preferences-note">{t.about}</p>
      {problem && <p role="alert">{t[problem]}</p>}
      {skills && !active.length && <p>{t.none}</p>}
      {active.map(row)}
      {aside.length > 0 && (
        <>
          <h4>{t.asideTitle}</h4>
          {aside.map(row)}
        </>
      )}
    </section>
  );
}
