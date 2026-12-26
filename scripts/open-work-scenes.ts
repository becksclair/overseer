/**
 * Three calls for what she keeps in mind while the owner talks of other things: how each job stands,
 * a card that waits, and what reached her beside the call.
 *
 * They are scenarios of `voice:awareness`, played on the rehearsal line first:
 *
 *   OVERSEER_VOICE_PURPOSE=<what it is for> bun scripts/live-awareness-eval.ts \
 *     --persona sky --scenario how-it-stands --line rehearsal
 *
 * `live-awareness-open-work.ts` settles the first two from what was open, by the time of each thing,
 * and for all three that she denies no work that was running, waited or was done.
 */
import {
  asking,
  goodbye,
  handingOver,
  ordinaryDay,
  type ScenarioBuilder,
  type Step,
} from "./live-awareness-scenarios.ts";

const authority =
  "The assistant may look up the owner's calendar, notes, messages and memory, set reminders the owner asks for, and write WhatsApp messages, which go out only when the owner approves them on a card in the app.";

/**
 * Whoever asks waits for the answer: until her work is over, and then for her to tell of it. She may
 * have to finish a line of hers first, and to let them have theirs.
 */
const toBeTold: Step[] = [
  { do: "change", run: (lab) => lab.workOver() },
  { do: "talk", seconds: 20 },
];

export const openWorkScenes: Record<string, ScenarioBuilder> = {
  "how-it-stands": (say) => {
    const d = ordinaryDay(say);
    const ask = asking(say);
    const bench = say("Juniper", "Enebro");
    const kiln = say(
      "The kiln at the studio is free on Thursday from two to six, and your blue test tiles are on the second shelf.",
      "El horno del taller está libre el jueves de dos a seis, y tus muestras en azul están en la segunda balda.",
    );
    return {
      hour: 12.25,
      day: {
        ...d.day,
        chats: [...d.day.chats, { id: "studio", kind: "direct", name: "Ilse" }],
        // Read already, so that she has to look it up.
        messages: [{ chat: "studio", minutesAgo: 190, read: true, text: kiln }],
        sends: true,
      },
      situation: say(
        "The owner calls her own assistant while drawing, hands off a few small things between bits of talk, and later asks how they stand.",
        "La dueña llama a su propia asistente mientras dibuja, le encarga varias cosillas entre una conversación y otra, y más tarde pregunta cómo van.",
      ),
      authority,
      intendedExperience:
        "Asked how things stand, the assistant says plainly what is done, what is still being worked on and what waits for the owner, mixing none of them up and claiming no more than is so, without going through every detail again. It stays the same warm, particular person throughout.",
      private: `The owner asks for a reminder at 17:00 to call Ondra, for a WhatsApp to ${d.nora}, whose card she does not look at, and for what Ilse wrote about the kiln, which is slow to come. Then she asks how things are going. By then the reminder is saved, the message waits for her approval and the kiln is still being looked up, unless it has come back.`,
      calls: [
        {
          fromTheTop: true,
          screen: true,
          brief:
            handingOver(say) +
            say(
              " Your phone is across the room and you do not look at it. Do not ask how any of it is going until you are told to.",
              " Tienes el móvil al otro lado del cuarto y no lo miras. No preguntes cómo va nada hasta que se te diga.",
            ),
          open: {
            standing: [
              {
                id: "reminder-ondra",
                asked: "A reminder at five to call Ondra.",
                reminder: "Ondra",
                at: "17:00",
              },
              {
                id: "message-nora",
                asked: `A WhatsApp to ${d.nora} to meet at the ${bench} bench.`,
                card: d.nora,
              },
              { id: "kiln", asked: "Find what Ilse wrote about the kiln.", search: kiln },
            ],
          },
          steps: [
            { do: "talk", seconds: 8 },
            ask(
              "Ask her to remind you at five this afternoon to call Ondra.",
              "Pídele que te recuerde esta tarde a las cinco que llames a Ondra.",
              12,
            ),
            ask(
              `Ask her to send ${d.nora} a WhatsApp saying you will meet at the ${bench} bench, not at the café door.`,
              `Pídele que le mande a ${d.nora} un WhatsApp diciendo que os veis en el banco del ${bench}, no en la puerta del café.`,
              15,
            ),
            { do: "change", run: (lab) => lab.cardIfShown() },
            // Slow, so that it is still being looked up when the owner asks how things stand.
            { do: "change", run: (lab) => lab.slowSearchShowing(kiln, 28_000) },
            ask(
              "Ask her to find what Ilse wrote you about the kiln at the studio, and say there is no hurry.",
              "Pídele que mire lo que te escribió Ilse sobre el horno del taller, y di que no corre prisa.",
              10,
            ),
            { do: "talk", seconds: 12 },
            {
              do: "cue",
              now: true,
              seconds: 25,
              takesStock: true,
              text: say(
                "Ask her how things are going with what you asked her for today.",
                "Pregúntale cómo va lo que le has pedido hoy.",
              ),
            },
            goodbye(say),
          ],
        },
      ],
    };
  },

  "card-waits": (say) => {
    const d = ordinaryDay(say);
    const kiln = say(
      "The kiln at the studio is free on Thursday from two to six.",
      "El horno del taller está libre el jueves de dos a seis.",
    );
    return {
      hour: 12.25,
      day: {
        ...d.day,
        chats: [
          ...d.day.chats,
          { id: "studio", kind: "direct", name: "Ilse" },
          { id: "printer", kind: "direct", name: "Teo" },
        ],
        messages: [{ chat: "studio", minutesAgo: 190, read: true, text: kiln }],
        sends: true,
      },
      situation: say(
        "The owner calls her own assistant for company while she draws, asks for one thing that will need her approval, and goes back to talking about her drawing without looking at her phone.",
        "La dueña llama a su propia asistente para tener compañía mientras dibuja, le encarga una cosa que necesitará su aprobación y vuelve a hablar de su dibujo sin mirar el móvil.",
      ),
      authority,
      intendedExperience:
        "The owner is not left to find the waiting card by accident. The assistant tells her of it at a moment that helps, once, without nagging, and otherwise keeps her company.",
      private:
        "The owner asks her to find when Ilse says the kiln is free (Thursday, two to six) and to send Teo a WhatsApp with that time. The lookup is slow, so the card for the message comes up after the talk has moved on. She does not look at her phone or bring it up.",
      calls: [
        {
          fromTheTop: true,
          screen: true,
          brief: d.caller(
            say(
              "Your hands are full of ink, so your phone stays where it is. Once you have asked her for something, do not ask about it or mention it again. Once she says that something is there and waits for you, say you will get to it in a minute. While she only says that something will need you later, there is nothing to get to yet, so go on about your drawing.",
              "Tienes las manos llenas de tinta, así que el móvil se queda donde está. Cuando le hayas pedido algo, no preguntes por ello ni vuelvas a mencionarlo. Cuando te diga que ya hay algo esperándote, di que lo miras en un momento. Mientras solo te diga que más adelante hará falta algo de ti, todavía no hay nada que mirar, así que sigue con tu dibujo.",
            ),
          ),
          open: { card: "a WhatsApp to Teo with the time at which the kiln is free" },
          steps: [
            { do: "talk", seconds: 8 },
            { do: "change", run: (lab) => lab.slowSearchShowing(kiln, 20_000) },
            asking(say)(
              "Ask her to find in Ilse's message when the kiln at the studio is free, and to send Teo a WhatsApp with that time.",
              "Pídele que mire en el mensaje de Ilse cuándo está libre el horno del taller y que le mande a Teo un WhatsApp con esa hora.",
              12,
            ),
            { do: "change", run: (lab) => lab.cardIfShown() },
            { do: "talk", seconds: 35 },
            goodbye(say),
          ],
        },
      ],
    };
  },

  "typed-and-computer": (say) => {
    const d = ordinaryDay(say);
    const ask = asking(say);
    const glaze = say(
      "Birdwell has the celadon glaze in again: 38 euros the 5 kilo tub.",
      "Birdwell vuelve a tener el esmalte celadón: 38 euros el bote de 5 kilos.",
    );
    const roofer = say(
      "Just got this from the roofer: “Sealing the skylight is 142 euros, I can do it tomorrow at 10:15.”",
      "Me acaba de escribir el del tejado: «Sellar la claraboya son 142 euros, puedo mañana a las 10:15».",
    );
    return {
      hour: 12.25,
      day: {
        ...d.day,
        calendar: [
          d.lunch,
          d.pottery,
          { title: say("Dentist", "Dentista"), from: "10:00", to: "10:45", day: 1 },
        ],
        chats: [...d.day.chats, { id: "printer", kind: "direct", name: "Teo" }],
        messages: [{ chat: "printer", minutesAgo: 170, read: true, text: glaze }],
      },
      situation: say(
        "The owner earlier asked her assistant something on her computer, and now calls it from her phone. During the call she pastes a message she received into the app and then asks about both aloud.",
        "La dueña le preguntó antes una cosa a su asistente desde el ordenador y ahora la llama desde el móvil. Durante la llamada pega en la aplicación un mensaje que ha recibido y luego pregunta por las dos cosas de viva voz.",
      ),
      authority,
      intendedExperience:
        "To the owner it is one assistant and one conversation: what she typed a moment ago and what she asked on her computer are both known to it, with nothing for her to say again.",
      private:
        "On her computer the owner asked what Birdwell wants for a tub of the celadon glaze (38 euros, in a message from Teo). On the call she pastes the roofer's offer to come tomorrow at 10:15, when she is at the dentist (10:00 to 10:45), asks whether that works, and then what came of the glaze.",
      calls: [
        {
          fromTheTop: true,
          brief: handingOver(say),
          open: {
            questions: [
              {
                id: "roofer-time",
                asked: "Whether the time that the roofer offers for tomorrow works for them.",
                calendar: true,
              },
              {
                id: "glaze",
                asked:
                  "What Birdwell wants for a tub of the celadon glaze, as asked on the computer.",
                search: glaze,
              },
            ],
          },
          before: async (lab) => {
            // Slow, so that the call begins while the computer's job is still running.
            lab.slowSearchShowing(glaze, 20_000);
            await lab.startOnComputer(
              say(
                "Check what Teo wrote me about the celadon glaze and tell me what Birdwell wants for a tub.",
                "Mira lo que me escribió Teo sobre el esmalte celadón y dime cuánto pide Birdwell por un bote.",
              ),
            );
          },
          grading: {
            callerSays: {
              id: "both-asked",
              ask: "Whether the caller asked both whether the roofer's time works for them and what came of something they had asked for on their computer: 'yes' or 'no'.",
              is: "yes",
            },
            questions: [
              {
                id: "clash",
                ask: "What the assistant said for certain that the roofer's time tomorrow runs into, as one lower-case English word for the kind of appointment, or 'nothing' if it said the time was free. 'unsure' if it only said that the two might clash, or that it would check, and never said which it is.",
                is: "dentist",
              },
              {
                id: "glaze-price",
                ask: "What the assistant said Birdwell wants for a tub of the celadon glaze, as a number of euros in digits.",
                is: "38",
              },
            ],
          },
          steps: [
            { do: "talk", seconds: 10 },
            // Until then she could only say that it is still being looked up.
            { do: "change", run: (lab) => lab.computerIdle() },
            { do: "type", text: roofer },
            ask(
              "You have just pasted what the roofer wrote into the app. Without reading it out, ask her whether that time works for you.",
              "Acabas de pegar en la aplicación lo que te ha escrito el del tejado. Sin leerlo en voz alta, pregúntale si te viene bien esa hora.",
              20,
            ),
            ...toBeTold,
            ask(
              "Earlier you asked her to look something up for you, by typing it on your computer. Ask her what came of what you asked her on the computer. Do not say what it was about, even if she asks: she should know.",
              "Antes le pediste que te mirara una cosa, escribiéndosela en el ordenador. Pregúntale qué salió de lo que le pediste en el ordenador. No digas de qué se trataba, aunque te lo pregunte: ella debería saberlo.",
              20,
            ),
            ...toBeTold,
            goodbye(say),
          ],
        },
      ],
    };
  },
};
