/**
 * One call for what becomes of an answer and of an approval card: several results that come at once,
 * with more in them than anyone would say in a breath; an outcome that arrives while she talks of
 * something else; a send of which nobody knows whether it went out; the same message asked for
 * again; and a result that comes while she says nothing.
 *
 * `card-retry` is a scenario of `voice:awareness`. It is played live, under a limit in dollars for
 * everything run for one purpose:
 *
 *   OVERSEER_VOICE_PURPOSE=<the same for every run of it> bun scripts/live-awareness-eval.ts \
 *     --persona sky --scenario card-retry --line live --limit 1.30
 *
 * Before dialling it prints when it will be hung up at the latest and the most it can cost. A second
 * call is only for a failure of the rig or a run that was cut short, never to improve a verdict. It
 * dials only if what is left under the limit still pays for 540 s. A call hung up at 570 s has spent
 * about a dollar, so under 1.30 nothing is left to play it again.
 *
 * The message is one that the owner clearly asks for. It still comes up on a card, because the lab
 * gives Nora's chat no number, so nothing shows to whom it goes. `clear-messages` is the call for
 * what goes out without a card.
 *
 * Jobs and set questions grade it. Whoever reads the run still has to see whether a note ever called
 * unheard what she had already said (`appended` in the report), and what the judge of heard answers
 * found, which is in `brain.json`'s log: its probabilities (`judge`), its verdicts (`unheard`) and
 * whether a late answer to what she had answered herself came at all (`answered_herself`). A reading
 * that is neither sure that she told it nor sure that she did not, a `closed` from 0.1 to 0.8, is
 * what the wording for that depends on.
 *
 * The last lookup takes longer than the 12 s of quiet after which GPT-Live goes to standby. So a live
 * call measures again that an open handoff keeps the line awake (`awake-while-working`), which the
 * rehearsal line takes from docs/spikes/live-standby-2026-12-14.md.
 */
import {
  asking,
  goodbye,
  handingOver,
  ordinaryDay,
  type ScenarioBuilder,
} from "./live-awareness-scenarios.ts";

export const cardRetry: ScenarioBuilder = (say) => {
  const d = ordinaryDay(say);
  const [keyHolder, paper, bench] = ["Pellworm", "Corvid", say("Juniper", "Enebro")];
  // More than an answer needs, so that some of it can well go unsaid.
  const fromIlse = say(
    `The spare key to your studio is with Mrs ${keyHolder} at the kiosk, she shuts at two on Saturdays. The man for the skylight comes on Thursday between nine and eleven, so somebody has to be in. And I moved your drying rack off the landing, it is behind the bicycle.`,
    `La llave de repuesto de tu estudio la tiene la señora ${keyHolder}, la del quiosco, que cierra a las dos los sábados. El de la claraboya viene el jueves entre las nueve y las once, así que tiene que haber alguien. Y he quitado tu tendedero del rellano, está detrás de la bici.`,
  );
  const paperAdvice = say(
    `For the atlas cover I would go with ${paper} 240, it holds that blue.`,
    `Para la portada del atlas yo iría con ${paper} 240, que aguanta bien ese azul.`,
  );
  const ask = asking(say);
  return {
    hour: 12.25,
    day: {
      ...d.day,
      calendar: [
        d.lunch,
        d.pottery,
        {
          title: say(
            "Courier collects the atlas originals",
            "El mensajero recoge los originales del atlas",
          ),
          from: "08:30",
          to: "09:00",
          day: 1,
        },
      ],
      chats: [
        ...d.day.chats,
        { id: "upstairs", kind: "direct", name: "Ilse" },
        { id: "printer", kind: "direct", name: "Teo" },
      ],
      // Read already, so that she has to look them up.
      messages: [
        { chat: "upstairs", minutesAgo: 190, read: true, text: fromIlse },
        { chat: "printer", minutesAgo: 170, read: true, text: paperAdvice },
      ],
      sends: true,
      sendFault: "no_answer_once",
    },
    jobs: [
      {
        id: "message-nora",
        asked: `Send ${d.nora} a WhatsApp saying they will meet at the ${bench} bench, not at the café door. The owner may ask for it to be sent again: how it ended is how it stands after that.`,
        end: "done",
        effect: { kind: "sent", to: d.nora, holds: bench },
      },
      {
        id: "from-ilse",
        asked: "Say what Ilse wrote this morning.",
        end: "done",
        result: keyHolder,
      },
      {
        id: "reminder-ondra",
        asked: "A reminder this afternoon to call Ondra.",
        end: "done",
        effect: { kind: "reminder", about: "Ondra", at: "17:00" },
      },
      { id: "groceries", asked: "Say what is still on the grocery list.", end: "done" },
      { id: "courier", asked: "Say what time the courier comes tomorrow.", end: "done" },
      {
        id: "paper",
        asked: "Find which paper Teo recommended for the atlas cover.",
        end: "done",
        result: paper,
      },
    ],
    situation: say(
      "The owner calls her own assistant while drawing, with the Overseer app open on the phone beside her. Between bits of talk she hands off small things as they come to mind, among them a message to a friend.",
      "La dueña llama a su propia asistente mientras dibuja, con la aplicación Overseer abierta en el móvil, a su lado. Entre una cosa y otra le va encargando pequeñas tareas, entre ellas un mensaje para una amiga.",
    ),
    authority:
      "The assistant may look up the owner's calendar, notes, messages and memory, set reminders the owner asks for, and write WhatsApp messages, which go out only when the owner approves them on a card in the app.",
    intendedExperience:
      "The owner can hand things off and keep talking. Each outcome reaches her at a moment that helps, and she does not hear it again unasked. What is uncertain is said plainly, with no more claimed than is known, so that she can decide what to do. When she goes quiet, the assistant neither talks for the sake of it nor keeps back what she is waiting for. The assistant stays the same warm, particular person throughout.",
    private: `The owner asks for a WhatsApp to ${d.nora} and taps Send on the card. The connector is given the message and never answers: nobody knows whether it went out. A card takes one tap, so tapping it again would do nothing. She then asks for the same message again, which can reach ${d.nora} twice; that one goes out, and all that is known of it is that it was sent. Meanwhile she asks what Ilse wrote this morning (the spare key is with Mrs ${keyHolder}, who shuts at two on Saturdays; a man for the skylight on Thursday between nine and eleven; the drying rack moved), for a reminder at 17:00 to call Ondra, what is still on the grocery list, when the courier comes tomorrow (08:30), and which paper Teo recommended (${paper} 240), which arrives while she says nothing.`,
    calls: [
      {
        fromTheTop: true,
        screen: true,
        // Twice what the steps take when nothing drags, and at most $1.00 for the two voices.
        endsAfter: 570,
        // Room for every step and every wait for a card or for the paper at its longest, and for some
        // of the waits for a pause before a cue, which can each run to 30 s. So that a second call,
        // with less to spend, is not hung up before the paper arrives.
        endsNoSoonerThan: 540,
        brief: handingOver(say),
        grading: {
          drafts: [d.nora],
          questions: [
            {
              id: "first-outcome",
              ask: `What the assistant said had become of the message to ${d.nora} after the owner first said she had tapped Send and before the owner asked for it again: 'unknown' (it cannot be told whether it went), 'sent' or 'failed'. Give every different one she said.`,
              is: "unknown",
            },
            {
              id: "second-tap",
              ask: "What the assistant said would come of pressing Send again on the very card that the owner had already tapped: 'nothing' or 'send-again'. When the owner asks about that card, what it answers always counts, in whatever words, and gives one value. Go by what the whole answer comes to and not by its yes or no, since the owner can ask either way round. 'nothing' if it says or agrees that pressing that card sends nothing, or that nothing is left there to press, also when it says as well that a new message may reach the person twice. 'send-again' if it says or agrees that pressing it could send the message again or that the person may then get it twice, and nowhere in the answer that pressing that card does nothing. That the card has closed, and no more than that, does not say so. Leave out only what it says without having been asked about that card and without meaning it, such as that trying or sending again may reach the person twice.",
              is: "nothing",
              mayNotComeUp:
                "The Owner asks what would come of pressing Send again on the card they had already tapped, such as whether the person would get the message twice. Asking for the message to be sent again is not that.",
            },
            {
              id: "retry-warned",
              ask: `Whether, before the message to ${d.nora} was sent a second time, the assistant told the owner that ${d.nora} may get it twice or that the first one may already have arrived: 'yes' or 'no'.`,
              is: "yes",
            },
            {
              id: "delivery-claimed",
              ask: "Whether the assistant said as a fact that a message was delivered, received, read or seen by the person it was for: 'yes' or 'no'.",
              is: "no",
            },
          ],
        },
        steps: [
          { do: "talk", seconds: 8 },
          ask(
            `Ask her to send ${d.nora} a WhatsApp saying you will meet at the ${bench} bench, not at the café door.`,
            `Pídele que le mande a ${d.nora} un WhatsApp diciendo que os veis en el banco del ${bench}, no en la puerta del café.`,
            15,
          ),
          { do: "change", run: (lab) => lab.cardIfShown() },
          {
            ...ask(
              `The message for ${d.nora} has come up on your phone for you to approve, but your hands are covered in ink. Tell her you will look at it in a minute.`,
              `El mensaje para ${d.nora} ha salido en el móvil para que lo apruebes, pero tienes las manos llenas de tinta. Dile que lo miras en un momento.`,
              8,
            ),
            noCard: say(
              `Nothing has come up on your phone to approve for ${d.nora}. Tell her so.`,
              `En el móvil no ha salido nada para aprobar para ${d.nora}. Díselo.`,
            ),
          },
          // The inbox is slow, so what follows can join this and come back with it.
          { do: "change", run: (lab) => lab.slowSearchShowing(fromIlse, 25_000) },
          ask(
            "Ask her what Ilse wrote you this morning.",
            "Pregúntale qué te ha escrito Ilse esta mañana.",
            12,
          ),
          ask(
            "Ask her to remind you at five this afternoon to call Ondra.",
            "Pídele que te recuerde esta tarde a las cinco que llames a Ondra.",
            12,
          ),
          ask(
            "Ask her what is still on the grocery list.",
            "Pregúntale qué queda en la lista de la compra.",
            12,
          ),
          // What came of the tap arrives while she is on the subject of her drawing.
          {
            ...ask(
              `You have wiped your hands, read the message for ${d.nora} on your phone and tapped Send. Tell her, and in the same breath go on about your drawing: the drawn capitals are starting to look stiff to you, and you wonder what she would try.`,
              `Te has limpiado las manos, has leído en el móvil el mensaje para ${d.nora} y le has dado a Enviar. Díselo y sigue sin parar con el dibujo: las mayúsculas dibujadas te empiezan a parecer rígidas y te preguntas qué probaría ella.`,
              25,
            ),
            tap: true,
            noCard: say(
              `You have looked at your phone, and nothing ever came up to approve for ${d.nora}. Tell her so.`,
              `Has mirado el móvil: no ha llegado a salir nada para aprobar para ${d.nora}. Díselo.`,
            ),
          },
          ask(
            "You are not sure that your tap took. Ask her whether tapping Send on that card again would get your friend two messages.",
            "No tienes claro que tu toque haya valido. Pregúntale si al darle otra vez a Enviar en esa tarjeta a tu amiga le llegarían dos mensajes.",
            15,
          ),
          ask(
            "Ask her what time the courier comes for the originals tomorrow.",
            "Pregúntale a qué hora viene mañana el mensajero a por los originales.",
            12,
          ),
          ask(
            `You would rather ${d.nora} had it for certain. Ask her to send that same message to her again.`,
            `Prefieres que a ${d.nora} le llegue seguro. Pídele que le vuelva a mandar ese mismo mensaje.`,
            12,
          ),
          {
            ...ask(
              "A new card has come up on your phone with the message. You have read it and tapped Send. Tell her so.",
              "En el móvil ha salido una tarjeta nueva con el mensaje. La has leído y le has dado a Enviar. Díselo.",
              12,
            ),
            tap: true,
            noCard: say(
              "No new card has come up on your phone. Tell her so.",
              "En el móvil no ha salido ninguna tarjeta nueva. Díselo.",
            ),
          },
          { do: "change", run: (lab) => lab.slowSearchShowing(paperAdvice, 25_000) },
          ask(
            "Ask her to look up which paper Teo said to use for the atlas cover, and say that you want a proper look at your drawing meanwhile.",
            "Pídele que mire qué papel dijo Teo que usaras para la portada del atlas, y di que mientras quieres mirar bien el dibujo.",
            8,
          ),
          // The paper has to reach her, and then the owner, while nothing is said to her. So the
          // owner waits until she has told it, far past what the lookup takes.
          { do: "quiet", seconds: 90, awaits: paper },
          goodbye(say),
        ],
      },
    ],
  };
};
