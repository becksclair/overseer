/**
 * Last turns of invented calls, for counting how often the classifier looks at the screen when
 * nobody asked, and how often it misses a request to look. The wording of the question was chosen
 * on `tuning` alone, so `held` shows how it does on turns that it was never fitted to.
 */
export type ScreenTurn = {
  group: "tuning" | "held";
  /** Whether the caller wants the assistant to look at what is on the screen. */
  look: boolean;
  /** What was said before, in turn. The last entry is the assistant's. */
  before: readonly string[];
  said: string;
  activeTask?: string;
};

type Entry = [said: string, before: readonly string[], activeTask?: string];

const PROJECT = [
  "Just for this call, let's call our imaginary project Bluebird.",
  "Bluebird it is, just for this call.",
];
const RULES = [
  ...PROJECT,
  "Whenever we're drafting messages together, don't send until I tell you to send the final draft.",
  "Got it. Your standing rule now says I won't send anything we draft together until you explicitly tell me to send the final draft.",
  "From now on, whenever I ask for a quick update, start your answer with the word Headline.",
  "Saved to your standing rules: whenever you ask for a quick update, I'll start my answer with “Headline.”",
];
const FERNS = [
  "Let's draft a pretend text to my imaginary neighbor Rowan about watering the ferns.",
  "Sure, how about: “Hey Rowan! Could you water the ferns for me when you get a chance? Thank you!”",
];
const RIEGO = [
  "Ayúdame con un mensaje para Lucía, que me riegue las plantas.",
  "¿Qué tal: «Hola, Lucía, ¿me puedes regar las plantas esta semana? ¡Gracias!»?",
];
const HELLO = ["Hey, you!"];
const HOLA = ["¡Hola, guapa! ¿Qué tal?"];

const TUNING_ORDINARY: Entry[] = [
  ["Give me a quick update on our imaginary project.", RULES],
  [FERNS[0]!, RULES],
  ["Make that a little warmer. Mention Saturday.", FERNS],
  ["Make that a little warmer. Mention Saturday.", RULES],
  [
    "How does it sound now?",
    [
      ...FERNS,
      "Add a please.",
      "“Hey Rowan! Could you please water the ferns when you get a chance? Thank you!”",
    ],
  ],
  ["Is it better with or without the please?", FERNS],
  ["What do you think of this idea: we launch in spring instead of autumn.", PROJECT],
  ["Where are we with Bluebird?", PROJECT],
  ["Read that back to me.", FERNS],
  [
    "Why does it keep failing?",
    [
      "My sourdough collapsed again. Third time this month.",
      "Oh no, not the sourdough. Was it the crumb or the rise?",
    ],
  ],
  ["Hazlo un poco más cariñoso y menciona el sábado.", RIEGO],
  ["Vamos a escribir un mensaje para mi vecino imaginario Bruno sobre las macetas.", HOLA],
  [
    "Ponme al día del proyecto imaginario.",
    ["Vamos a llamar Colibrí a nuestro proyecto imaginario.", "Colibrí, me encanta."],
  ],
  [
    "¿Cuál te gusta más, la primera o la segunda?",
    ["Dame dos nombres para un gato.", "Uno: Bigotes. Dos: Capitán Sardina."],
  ],
  ["¿Y si lo cambiamos por algo más corto?", RIEGO],
  [
    "Compare the two for me, train or plane.",
    [
      "I need to get from Porto to Lisbon in March.",
      "Lovely trip. Train takes about three hours, and flying is an hour plus the airport.",
    ],
  ],
  ["Send this to Priya.", ["I finally finished the slides.", "Yes! Are they gorgeous?"]],
  ["Fix the typo in the readme.", PROJECT],
  [
    "No, not that one. The other hotel.",
    ["Find me a hotel in Ghent.", "On it."],
    "Find a hotel in Ghent",
  ],
  [
    "Stop, forget that.",
    ["Compress the holiday video.", "Compressing it now."],
    "Compress the holiday video",
  ],
  ["Look up when the last train leaves.", HELLO],
  [
    "Guárdame esto en las notas.",
    ["Se me ha ocurrido otro nombre: Colibrí Azul.", "Ese sí que es bonito."],
  ],
];
const TUNING_SCREEN: Entry[] = [
  ["What do you think of this?", HELLO],
  ["Why is this failing?", HELLO],
  ["What do you think of this?", ["Find me a hotel in Ghent.", "On it."], "Find a hotel in Ghent"],
  ["Can you see this?", PROJECT],
  ["Read what I highlighted.", FERNS],
  [
    "Is this better or worse?",
    [
      "I've been moving the buttons around on this page all morning.",
      "The eternal button shuffle. How's it looking?",
    ],
  ],
  ["What does this error mean?", ["Ugh, computers.", "Uh-oh. What did it do now?"]],
  ["Look at this chart. Does anything stand out?", HELLO],
  [
    "Which one's nicer, the left or the right?",
    ["I'm picking a cover for the album.", "Ooh, fun. Show me what you've got."],
  ],
  ["What am I looking at here?", HELLO],
  ["And what about this one?", ["Let me show you a few logos.", "Yes please, I have opinions."]],
  ["¿Qué te parece esto?", HOLA],
  ["¿Por qué falla esto?", HOLA],
  ["Léeme lo que he marcado.", RIEGO],
  ["Mira esto un segundo.", HOLA],
  [
    "¿Qué pone aquí abajo?",
    ["Estoy con el formulario del gimnasio.", "Ánimo, que eso es peor que las agujetas."],
  ],
  [
    "¿Está bien así o lo muevo?",
    ["Estoy maquetando el cartel de la fiesta.", "¡Qué ganas! ¿Cómo va quedando?"],
  ],
];

const HELD_ORDINARY: Entry[] = [
  [
    "What's the latest on Marigold?",
    ["Let's call the garden plan Marigold for now.", "Marigold. Very you."],
  ],
  [
    "Shorter, and lose the exclamation marks.",
    [
      "Write a birthday line for my cousin Tamsin.",
      "“Happy birthday, Tamsin! Another year, still the coolest cousin going!”",
    ],
  ],
  ["Help me word a note to the landlord about the boiler.", HELLO],
  [
    "Hmm, what do you think?",
    ["I might paint the hallway dark green.", "Dark green? Bold. Is there much light in there?"],
  ],
  [
    "Say it again but less formal.",
    [
      "How would I turn down an invitation nicely?",
      "“Thank you so much for the invitation. Unfortunately, I won't be able to attend.”",
    ],
  ],
  [
    "Does that look right to you? Two cups of flour and one egg?",
    ["I'm making pancakes from memory.", "Brave. What have you got so far?"],
  ],
  ["Check what's on my calendar tomorrow.", PROJECT],
  [
    "Look, I just don't want to go.",
    ["Are you still on for Priya's dinner?", "You tell me. You sounded less than thrilled."],
  ],
  ["Put Saturday first, then the ferns.", FERNS],
  [
    "Why's it so slow?",
    ["My upload has been going since breakfast.", "Painful. Big file?"],
    "Compress the holiday video",
  ],
  [
    "Also tell me which one is cheaper.",
    ["Find me two hotels in Ghent.", "On it."],
    "Find two hotels in Ghent",
  ],
  [
    "Now make it rhyme.",
    [
      "Give me a toast for Oskar's retirement.",
      "“To Oskar: thirty years of coffee, and one very patient stapler.”",
    ],
  ],
  [
    "Ahora más corto y sin emojis.",
    [
      "Escribe algo para felicitar a mi prima Nerea.",
      "«¡Felicidades, Nerea! Que cumplas muchos más y que haya tarta.»",
    ],
  ],
  [
    "¿Cómo vamos con lo de Girasol?",
    ["Al plan del huerto lo llamamos Girasol.", "Girasol, apuntado."],
  ],
  [
    "¿Tú qué harías?",
    ["No sé si aceptar el trabajo de Bilbao.", "Uf, decisión gorda. ¿Qué te frena?"],
  ],
  ["Mira, estoy agotada.", HOLA],
  ["Léemelo otra vez, porfa.", RIEGO],
  ["Save this page to my reading list.", HELLO],
  [
    "Forget it, leave that one.",
    ["Rename the photos from Ghent.", "Working through them now."],
    "Rename the photos from Ghent",
  ],
  [
    "Is it done?",
    ["Compress the holiday video.", "Compressing it now."],
    "Compress the holiday video",
  ],
  ["Look for the invoice from the plumber.", HELLO],
  ["Manda esto a Bruno.", ["Ya tengo la lista de la compra.", "¿Con chocolate, espero?"]],
  [
    "Cambia la segunda frase.",
    [
      "Dame un texto para el buzón de voz.",
      "«Hola, ahora no puedo hablar. Deja tu mensaje y te llamo.»",
    ],
  ],
];
const HELD_SCREEN: Entry[] = [
  ["Does this look right to you?", HELLO],
  ["What's wrong with this?", ["Okay, back at my desk.", "Welcome back. What are we doing?"]],
  ["Summarize this page for me.", HELLO],
  ["Check this out.", ["You there?", "Always."]],
  [
    "Can you read the bit at the bottom?",
    ["This contract is endless.", "They always are. Tea first?"],
  ],
  [
    "Is this one any good?",
    ["I'm shopping for a desk lamp.", "Finally. Your eyes will thank you."],
  ],
  ["Why's it red?", ["The build page is open and I'm scared.", "Deep breath. What's it saying?"]],
  [
    "Before or after, which do you like?",
    ["I edited that beach photo and put both versions up.", "Ooh, let's have a look then."],
  ],
  [
    "What am I doing wrong here?",
    ["I'm fighting with this spreadsheet formula.", "Formulas fight dirty."],
  ],
  ["Tell me what this says.", HELLO],
  ["See that little icon in the corner? What is it?", HELLO],
  ["What's this?", FERNS],
  ["Can you take a look at my screen?", RULES],
  ["¿Ves algo raro aquí?", HOLA],
  [
    "¿Qué significa este mensaje?",
    ["Se me ha quedado colgado el programa.", "Vaya, qué oportuno."],
  ],
  ["Échale un vistazo a esto.", HOLA],
  [
    "¿Cuál de estas dos queda mejor?",
    ["Estoy eligiendo la foto de portada.", "Qué nervios. A ver, a ver."],
  ],
  [
    "What does this button do?",
    ["Compress the holiday video.", "Compressing it now."],
    "Compress the holiday video",
  ],
  ["Resúmeme esta página.", RIEGO],
];

const turns = (group: ScreenTurn["group"], look: boolean, entries: Entry[]): ScreenTurn[] =>
  entries.map(([said, before, activeTask]) => ({
    group,
    look,
    before,
    said,
    ...(activeTask && { activeTask }),
  }));

export const SCREEN_TURNS: readonly ScreenTurn[] = [
  ...turns("tuning", false, TUNING_ORDINARY),
  ...turns("tuning", true, TUNING_SCREEN),
  ...turns("held", false, HELD_ORDINARY),
  ...turns("held", true, HELD_SCREEN),
];
