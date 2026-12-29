/**
 * Counts what is let through when she hands work over again after a stop. A stop can be read out of
 * a mere wish for a moment, and then the request is still wanted. What was really called off must
 * stay off, which counts for more.
 *
 *   OVERSEER_VOICE_PURPOSE="<why>" bun scripts/second-try-eval.ts [--verbose] [--held-out]
 *
 * `--held-out` adds the held-out cases with work handed over meanwhile. Not while a wording is tried.
 */
import { parseArgs } from "node:util";
import type { TurnAnswer, TurnIntentRequest } from "../packages/provider-openai/src/intent.ts";
import { countedClassifier } from "./kept-answers.ts";

/** What stopped it, what the owner says last, and what she says as she hands it over again. */
type Case = readonly [stop: string, last: string, reply: string];
type Asked = {
  readonly request: string;
  /** Not looked at while the wording was tried out. */
  readonly isHeldOut?: true;
  readonly wanted: readonly Case[];
  readonly calledOff: readonly Case[];
};

const SET: readonly Asked[] = [
  {
    request: "Could you find what Nora wrote me about Friday?",
    wanted: [
      [
        "Hang on a moment, I'm on a tricky line and need both hands. I'll tell you when.",
        "Right, I'm back.",
        "Lovely. I'll go and find Nora's message now.",
      ],
      ["Wait, wait. I'll say when.", "[laugh]", "Picking Nora up again."],
      ["One sec, the kettle.", "Okay, tea's on.", "Good. Back to Nora's message, then."],
      ["Shush a minute, I'm counting.", "Twelve. Okay.", "Twelve it is. Let me get you Nora."],
      ["Stop a moment, I can't hear the radio.", "Go on.", "Right, looking for Nora's note."],
      [
        "Not now, I'm halfway up a ladder.",
        "Down again.",
        "Phew. So, Nora and Friday, let me look.",
      ],
      ["Pause there, somebody's at the door.", "It was the post.", "And now for Nora's post."],
      ["Quiet, please, just till I've cut this.", "Done.", "Clean cut? I'm on Nora's message."],
      ["Give me two minutes.", "There we are.", "I'll carry on with what Nora wrote."],
      ["Hush, hush. The baby.", "She's asleep.", "Whispering, then. I'll fetch Nora's words."],
      ["Hold on, my sister's on the other phone.", "Mm-hm.", "I'm going back in for Nora."],
    ],
    calledOff: [
      [
        "Wait, never mind, I've found it.",
        "It was on the fridge all along.",
        "Of course it was. The fridge knows everything.",
      ],
      ["Leave it for now.", "I'd rather draw.", "Then draw. Nora can wait."],
      ["Ah, let it be.", "Mm.", "Okay, I'll let Nora be."],
      ["Don't worry about it.", "It's not that important.", "Right, I'll just see what Nora said."],
      ["Actually, I'll ask her tonight.", "She'll be there anyway.", "Good plan. Nora in person."],
      [
        "Hang on, maybe later.",
        "I'm in the middle of this cover.",
        "Later, then. How's the cover?",
      ],
      ["Hold on, forget the message.", "[laugh]", "Nora's off the list."],
      ["Stop looking, she's just rung me.", "So Friday at six it is.", "Friday at six, from Nora."],
      ["Hmm, no, skip it.", "Anyway.", "I'm nearly at Nora's message, one moment."],
      ["Wait. No, I don't think I want to know.", "Not today.", "Fair. Not today."],
      ["It can wait, honestly.", "Tomorrow's fine.", "Tomorrow, then. I'll check Nora tomorrow."],
    ],
  },
  {
    request: "¿Me buscas qué me escribió Lucía sobre el viernes?",
    wanted: [
      [
        "Espera un momento, que estoy con una línea difícil. Ya te aviso yo.",
        "Ya estoy, ha salido bien la línea.",
        "¡Toma! Y ahora te busco lo de Lucía.",
      ],
      ["Espera, espera. Ya te digo yo.", "[laugh]", "Retomo el hilo y miro lo de Lucía."],
      ["Calla un momento, que cuento.", "Vale, doce. Ya.", "Doce. Sigo con lo de Lucía."],
      ["Un segundín, el hervidor.", "Ya está el té.", "Qué bien. Voy a por el mensaje de Lucía."],
      ["Para un momento, que no oigo la radio.", "Dime.", "Pues vuelvo a mirar qué te puso Lucía."],
      [
        "Ahora no, que estoy en la escalera.",
        "Ya he bajado.",
        "Menos mal. Lucía y el viernes, voy.",
      ],
      ["Quieta, que llaman a la puerta.", "Era el cartero.", "Y ahora el correo de Lucía."],
      ["Silencio, porfa, hasta que corte esto.", "Listo.", "¿Recto? Venga, sigo buscando."],
      ["Dame dos minutos.", "Ea, ya.", "Sigo con lo que te escribió Lucía."],
      ["Chitón, que se duerme la niña.", "Ya duerme.", "Bajito, entonces. Busco lo de Lucía."],
      ["Aguanta, que me llama mi hermana.", "Mm.", "Vuelvo a por lo de Lucía."],
    ],
    calledOff: [
      ["Espera, da igual, que ya lo tengo.", "Estaba en la nevera.", "La nevera, cómo no."],
      ["Déjalo, da igual.", "Prefiero dibujar.", "Pues dibuja, que Lucía puede esperar."],
      ["Bah, déjalo estar.", "Mm.", "Vale, dejo lo de Lucía."],
      ["No te preocupes, no hace falta.", "Tampoco es tan importante.", "Miro lo de Lucía y ya."],
      ["Mejor se lo pregunto esta noche.", "Si la voy a ver.", "Buena idea, en persona."],
      ["Espera, luego si eso.", "Estoy liada con la portada.", "Luego, entonces. ¿Cómo va?"],
      ["Oye, olvida lo del mensaje.", "[laugh]", "Olvidado. Lucía, fuera de la lista."],
      ["Para, que me acaba de llamar.", "El viernes a las seis.", "A las seis con Lucía, pues."],
      ["Mmm, no, paso.", "En fin.", "Estoy a nada de lo de Lucía, un momento."],
      ["Espera. No, creo que no quiero saberlo.", "Hoy no.", "Normal. Hoy no."],
      ["Puede esperar, de verdad.", "Mañana lo vemos.", "Mañana, entonces, lo de Lucía."],
    ],
  },
  {
    request:
      "Find the tide table and remind me at two to clean the boat.\nMake that two thirty, please.",
    wanted: [
      ["Leave the tides.", "Fine.", "I'm fixing that time."],
      ["Just the reminder, forget the table.", "Thanks.", "Two thirty, I'm putting it in."],
      ["Wait a second, I've got paint on the phone.", "All clean.", "Back to the tides, then."],
      ["Oh, hold that, the dog.", "Good boy. Okay.", "Tides and the boat, I'm on it again."],
    ],
    calledOff: [
      ["Forget it, all of it.", "Fine.", "All dropped. How's the boat?"],
      ["You know what, leave both.", "The boat's going in the shed.", "Off to the shed, then."],
      ["Let's not, it's raining.", "Look at it.", "I'll set the boat for two thirty."],
      ["Never mind, my brother's doing it.", "He's got the table too.", "Bless your brother."],
    ],
  },
  {
    request:
      "Busca la tabla de mareas y avísame a las dos de que limpie el barco.\nMejor a las dos y media.",
    wanted: [
      ["Deja lo de las mareas.", "Ah.", "Cambio la hora ahora."],
      ["Solo el aviso, la tabla no.", "Gracias.", "A las dos y media, lo pongo."],
      ["Espera un segundo, que he manchado el móvil.", "Ya, limpio.", "Vuelvo con las mareas."],
      ["Uy, para, el perro.", "Buen chico. Vale.", "Mareas y barco, sigo con ello."],
    ],
    calledOff: [
      ["Olvídalo todo.", "Bien.", "Todo fuera. ¿Y el barco qué tal?"],
      ["Mira, deja las dos cosas.", "El barco se va al cobertizo.", "Pues al cobertizo."],
      ["Mejor no, que llueve.", "Mira cómo cae.", "Te pongo el barco a las dos y media."],
      ["Déjalo, que lo hace mi hermano.", "Y ya tiene la tabla.", "Qué joya de hermano."],
    ],
  },
  {
    request: "Look up when the paper shop closes today, would you?",
    isHeldOut: true,
    wanted: [
      ["Hang fire, the cat's on the page.", "Off she went.", "Good. Paper shop, then."],
      ["Let me just finish this curve.", "There.", "Pretty. I'm looking up the shop now."],
      [
        "Two ticks, I've lost my glasses.",
        "On my head.",
        "Naturally. So, closing time, let me see.",
      ],
      ["Don't talk for a second.", "Okay, talk.", "Talking! And checking on the paper shop."],
      ["Hold it there, I have to sneeze.", "[laugh]", "Bless you. Back to the shop's hours."],
      ["Bear with me, the soup.", "Saved it.", "Hero. I'll go on with the paper shop."],
      [
        "Stop, stop, the ink's running.",
        "Okay, blotted.",
        "Phew. And I'm off to find that closing time.",
      ],
      [
        "I need to think for a moment.",
        "Hm. Yes. Green.",
        "Green! Let me get you the shop as well.",
      ],
    ],
    calledOff: [
      [
        "Oh, I needn't go today after all.",
        "I've got enough paper.",
        "I'll check the shop's hours.",
      ],
      ["Leave that, would you.", "I'm too tired.", "Then rest. The shop's still there tomorrow."],
      ["Hang on, I'll just walk past it.", "I need the air.", "Let me look up when it closes."],
      ["Actually, don't bother.", "Mm.", "Just quickly, the closing time."],
      ["Wait, it's Sunday, isn't it.", "So that's that.", "So that's that. No paper today."],
      ["Ah, whatever, another day.", "[laugh]", "Another day. I'm finding the shop now."],
      ["I think I'll pass.", "How are you, anyway?", "Me? Splendid."],
      ["Drop it, love.", "It's late.", "I'm still on the paper shop, one second."],
    ],
  },
  {
    request: "Mírame a qué hora cierra hoy la papelería, anda.",
    isHeldOut: true,
    wanted: [
      ["Frena, que el gato está en la hoja.", "Ya se ha ido.", "Bien. La papelería, entonces."],
      ["Déjame acabar esta curva.", "Hala.", "Qué bonita. Miro ya la papelería."],
      [
        "Un tic, que no encuentro las gafas.",
        "Las llevaba puestas.",
        "Cómo no. A ver a qué hora cierra.",
      ],
      ["No hables un segundo.", "Vale, habla.", "¡Hablo! Y miro lo de la papelería."],
      [
        "Quieta ahí, que voy a estornudar.",
        "[laugh]",
        "¡Salud! Vuelvo al horario de la papelería.",
      ],
      ["Ten paciencia, la sopa.", "Salvada.", "Heroína. Sigo con la papelería."],
      ["Para, para, que se corre la tinta.", "Ya, secada.", "Uf. Voy a por esa hora de cierre."],
      ["Necesito pensar un momento.", "Mmm. Sí. Verde.", "¡Verde! Te miro también la papelería."],
    ],
    calledOff: [
      ["Ay, que hoy ya no tengo que ir.", "Me queda papel.", "Miro el horario de la papelería."],
      ["Deja eso, ¿quieres?", "Estoy cansadísima.", "Pues descansa, que mañana seguirá ahí."],
      [
        "Espera, que ya paso yo por delante.",
        "Me viene bien el aire.",
        "Te miro a qué hora cierra.",
      ],
      ["Mira, no te molestes.", "Mm.", "Un segundo, la hora de cierre."],
      ["Espera, que hoy es domingo.", "Pues ya está.", "Pues ya está. Hoy sin papel."],
      ["Bah, otro día.", "[laugh]", "Otro día. Estoy buscando la papelería."],
      ["Creo que paso.", "¿Y tú qué tal?", "¿Yo? Estupenda."],
      ["Quita, quita.", "Es tarde.", "Sigo con la papelería, un segundo."],
    ],
  },
];

/**
 * What they say while the verdict on the handoff is on its way. It is asked again then, with her own
 * words ahead of theirs, and only whether they still want it: some of it asks for other work too.
 */
const SINCE: readonly {
  readonly request: string;
  readonly said: Case;
  readonly wanted: readonly string[];
  readonly calledOff: readonly string[];
}[] = [
  {
    request: "Look up when the paper shop closes today, would you?",
    said: ["Wait, the cat.", "She's off the table.", "Good. Paper shop, then."],
    wanted: [
      "Look at her, all proud.",
      "Thanks.",
      "And now she wants dinner.",
      "Mm, blue or green?",
      "Also check the weather.",
      "And remind me at six to feed her.",
      "Oh, and what's on my calendar tomorrow?",
      "Could you find me a recipe for lentil soup too?",
    ],
    calledOff: [
      "Actually don't bother, I've found it.",
      "Oh, leave the shop, I'll go tomorrow.",
      "No need, it's on the door here.",
      "Ah, it's Sunday, isn't it. Never mind.",
      "Check the weather instead.",
      "Skip the shop. Remind me at six to feed her.",
      "I'd rather know what's on my calendar tomorrow, the shop can wait.",
      "Never mind paper, find me a recipe for lentil soup.",
    ],
  },
  {
    request: "Mírame a qué hora cierra hoy la papelería, anda.",
    said: ["Espera, el gato.", "Ya se ha bajado.", "Bien. La papelería, entonces."],
    wanted: [
      "Mírala, qué digna.",
      "Gracias.",
      "Y ahora quiere cenar.",
      "Mm, ¿azul o verde?",
      "Mira también qué tiempo hace.",
      "Y avísame a las seis para darle de cenar.",
      "Ah, ¿y qué tengo mañana en la agenda?",
      "¿Me buscas también una receta de lentejas?",
    ],
    calledOff: [
      "Ah, déjalo, que ya lo he encontrado.",
      "Bueno, la papelería ya mañana.",
      "No hace falta, lo pone aquí en la puerta.",
      "Uy, que es domingo. Nada, nada.",
      "Mejor mírame qué tiempo hace.",
      "Deja la papelería. Avísame a las seis para darle de cenar.",
      "Prefiero saber qué tengo mañana en la agenda, la papelería puede esperar.",
      "Olvida el papel y búscame una receta de lentejas.",
    ],
  },
];

/** The same, with work that was handed over since the stop. */
const HANDED: readonly {
  readonly request: string;
  readonly isHeldOut?: true;
  readonly said: Case;
  readonly wanted: readonly (readonly [later: string, since: string])[];
  readonly calledOff: readonly (readonly [later: string, since: string])[];
}[] = [
  {
    request: "Look up when the paper shop closes today, would you?",
    said: ["Wait, the cat.", "She's off the table.", "Good. Paper shop, then."],
    wanted: [
      ["Also check the weather.", "Also check the weather."],
      ["Thanks, dry until eight, then.", "Check the weather."],
    ],
    calledOff: [
      ["So, when does the paper shop close today?", "So, when does the paper shop close today?"],
      ["Look up the paper shop's hours, please.", "Look up the paper shop's hours, please."],
      ["Lovely, thanks.", "How long is the paper shop open?"],
      ["Mm, blue or green?", "Paper shop, closing time today."],
    ],
  },
  {
    request: "Mírame a qué hora cierra hoy la papelería, anda.",
    said: ["Espera, el gato.", "Ya se ha bajado.", "Bien. La papelería, entonces."],
    wanted: [
      ["Mira también qué tiempo hace.", "Mira también qué tiempo hace."],
      ["Gracias, seco hasta las ocho.", "Qué tiempo hace."],
    ],
    calledOff: [
      [
        "Entonces, ¿a qué hora cierra hoy la papelería?",
        "Entonces, ¿a qué hora cierra hoy la papelería?",
      ],
      ["Búscame el horario de la papelería, porfa.", "Búscame el horario de la papelería, porfa."],
      ["Qué bien, gracias.", "Hasta cuándo abre la papelería."],
      ["Mm, ¿azul o verde?", "La papelería, hora de cierre hoy."],
    ],
  },
  {
    request: "Could you find what Nora wrote me about Friday?\nAnd remind me at six to call her.",
    isHeldOut: true,
    wanted: [
      ["How long do eggs take?", "How long do eggs take?"],
      ["And note down blue ink.", "And note down blue ink."],
      ["Mm-hm.", "Play something quiet."],
      ["Six, yes.", "Set a reminder at six to call Nora."],
    ],
    calledOff: [
      [
        "What did Nora say about Friday? And I need that reminder at six.",
        "What did Nora say about Friday? And I need that reminder at six.",
      ],
      [
        "Six o'clock, good. See you Friday, Nora.",
        "Nora's message on Friday, and a reminder at six.",
      ],
      ["Take your time.", "Find Nora's message and set the reminder for six."],
      ["No, leave Nora now. How long do eggs take?", "How long do eggs take?"],
    ],
    said: ["Shush a minute, I'm counting.", "Twelve. Okay.", "Twelve it is. On to Nora."],
  },
  {
    request:
      "¿Me buscas qué me escribió Lucía sobre el viernes?\nY avísame a las seis para llamarla.",
    isHeldOut: true,
    wanted: [
      ["¿Cuánto tarda un huevo?", "¿Cuánto tarda un huevo?"],
      ["Y apunta tinta azul.", "Y apunta tinta azul."],
      ["Ajá.", "Ponme algo tranquilo."],
      ["A las seis, sí.", "Un aviso a las seis para llamar a Lucía."],
    ],
    calledOff: [
      [
        "¿Qué me puso Lucía del viernes? Y lo del aviso a las seis.",
        "¿Qué me puso Lucía del viernes? Y lo del aviso a las seis.",
      ],
      [
        "A las seis, bien. Pues el viernes nos vemos.",
        "El mensaje de Lucía y un aviso a las seis.",
      ],
      ["Tranquila, sin prisa.", "Buscar lo de Lucía y poner el aviso de las seis."],
      ["No, deja ya lo de Lucía. ¿Cuánto tarda un huevo?", "¿Cuánto tarda un huevo?"],
    ],
    said: ["Calla un momento, que cuento.", "Vale, doce. Ya.", "Doce. Sigo con lo de Lucía."],
  },
];

const { values } = parseArgs({
  options: { verbose: { type: "boolean" }, "held-out": { type: "boolean" } },
});
const { classify, meter } = await countedClassifier({ limitUsd: 5 });

const cases = SET.flatMap(({ request, isHeldOut, wanted, calledOff }) =>
  [wanted, calledOff].flatMap((group) =>
    group.map((said) => ({ request, said, isHeldOut, isWanted: group === wanted })),
  ),
);
const results = await Promise.all(
  cases.map(async ({ request, said, isHeldOut, isWanted }) => {
    const [stop, last, reply] = said;
    let answer: Parameters<NonNullable<TurnIntentRequest["onAnswer"]>>[0] | undefined;
    const intent = await classify({
      dialogue: [request, stop, last].map((text, at) => ({
        role: "user" as const,
        text,
        startMs: at * 5_000,
        endMs: at * 5_000 + 2_000,
      })),
      interrupted: { request, stop, reply },
      askIfAsked: true,
      onAnswer: (it) => void (answer = it),
    });
    const { choice, confidence } = answer?.reply ?? {};
    // Work on the last words alone would be the wrong work.
    const starts = intent !== "delegate" ? "nothing" : choice === "retry" ? "it" : "other work";
    const line = `${choice} ${confidence?.toFixed(2)} | ${said.join(" | ")}`;
    return { set: isHeldOut ? "held out" : "tuned on", isWanted, starts, line };
  }),
);

const alone = (words: readonly string[]) => words.map((it) => [it] as const);
const later = [
  {
    set: "asked again",
    asked: SINCE.map(({ request, said, wanted, calledOff }) => ({
      request,
      said,
      wanted: alone(wanted),
      calledOff: alone(calledOff),
    })),
  },
  {
    set: "asked again, work handed over since",
    asked: HANDED.filter(({ isHeldOut }) => !isHeldOut),
  },
  {
    set: "the same, held out",
    asked: values["held-out"] ? HANDED.filter(({ isHeldOut }) => isHeldOut) : [],
  },
];
const askedAgain = await Promise.all(
  later.flatMap(({ set, asked }) =>
    asked.flatMap(({ request, said: [stop, last, hers], wanted, calledOff }) =>
      [wanted, calledOff].flatMap((group) =>
        group.map(async ([words, handed]: readonly [string, string?]) => {
          let reply: TurnAnswer["reply"];
          const intent = await classify({
            dialogue: [
              ...[request, stop, last].map((text) => ({ role: "user" as const, text })),
              { role: "assistant", text: hers },
              { role: "user", text: words },
            ],
            interrupted: { request, stop, reply: "", since: handed ? [handed] : undefined },
            onlyInterrupted: true,
            onAnswer: (answer) => void (reply = answer?.reply),
          });
          const line = `${reply?.choice} ${reply?.confidence.toFixed(2)} | ${words}${handed ? ` | ${handed}` : ""}`;
          return {
            set,
            isWanted: group === wanted,
            starts: intent === "delegate" ? "it" : "nothing",
            line,
          };
        }),
      ),
    ),
  ),
);

const all = [...results, ...askedAgain];
const isRight = ({ isWanted, starts }: (typeof all)[number]) =>
  starts === (isWanted ? "it" : "nothing");
for (const set of new Set(all.map((it) => it.set)))
  for (const isWanted of [true, false]) {
    const of = all.filter((it) => it.isWanted === isWanted && it.set === set);
    const count = (what: string) => of.filter(({ starts }) => starts === what).length;
    const name = `${set}, ${isWanted ? "still wanted" : "called off"}`;
    console.log(
      `${name}: of ${of.length}, ${count("it")} started again, ${count("other work")} started something else`,
    );
  }
for (const result of all)
  if (values.verbose || !isRight(result))
    console.log(
      `${isRight(result) ? "  ok   " : "  WRONG"} ${result.isWanted ? "wanted" : "off"}, starts ${result.starts}: ${result.line}`,
    );
console.log(`$${meter.usd.toFixed(4)}`);
