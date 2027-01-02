import type { OutgoingMessage, VoiceLocale } from "@overseer/protocol";
import type { CardClosed } from "./open-cards.ts";
import type { PluginPermissionTier } from "./plugin-state-store.ts";
import { quotedLabel } from "./prompts/en.ts";

/** What the owner reads, in each language that Overseer speaks. */
export type Words = Record<VoiceLocale, string>;

/**
 * Why the owner is asked. The card and its note in the inbox say it in their language: what waits,
 * then why it needs their tap. `exact` is the same reason for the worker, the log and Kate.
 */
export type Reason = { exact: string } & Words;

const reason = (exact: string, en: string, es: string, it: string): Reason => ({
  exact,
  en,
  "es-ES": es,
  "it-IT": it,
});

/** Joins what one card has to say. */
export const together = (reasons: readonly Reason[]): Reason => {
  const joined = (part: keyof Reason) => reasons.map((one) => one[part]).join(" ");
  return {
    exact: joined("exact"),
    en: joined("en"),
    "es-ES": joined("es-ES"),
    "it-IT": joined("it-IT"),
  };
};

export const reviewMessage = reason(
  "Review this message before sending.",
  "Kate prepared this for you, so please check it before it goes out.",
  "Está preparado para ti. Revísalo antes de que salga.",
  "È pronto. Controlla prima dell’invio.",
);

/** A note in the inbox does not show the message, so it says whom it is for. */
export const messageWaits = (to: string): Words =>
  to
    ? {
        en: `A message to ${to} is ready to be sent.`,
        "es-ES": `Hay un mensaje para ${to} listo para enviar.`,
        "it-IT": `C’è un messaggio pronto da inviare a ${to}.`,
      }
    : {
        en: "A message is ready to be sent.",
        "es-ES": "Hay un mensaje listo para enviar.",
        "it-IT": "C’è un messaggio pronto da inviare.",
      };

export const reminderWaits = (title: string): Words => ({
  en: `A reminder needs your approval: ${title}`,
  "es-ES": `Un recordatorio necesita tu aprobación: ${title}`,
  "it-IT": `Un promemoria aspetta la tua approvazione: ${title}`,
});

export const YOUR_REQUEST: Words = {
  en: "Your request",
  "es-ES": "Tu solicitud",
  "it-IT": "La tua richiesta",
};

export const HOW_TO_ANSWER: Words = {
  en: "Open the conversation to answer. Nothing is done until you do.",
  "es-ES": "Abre la conversación para responder. No se hace nada hasta que respondas.",
  "it-IT": "Apri la conversazione per rispondere. Finché non rispondi non succede nulla.",
};

export const orderWaits = ({ en, "es-ES": es, "it-IT": it }: Words) =>
  reason(
    `An order is about to be placed: ${en}. If you approve, the last button is clicked once. If you do not, nothing is bought.`,
    `An order is ready: ${en}. If you approve, it is placed once. If you do not, nothing is bought.`,
    `Hay un pedido listo: ${es}. Si lo apruebas, se hace una sola vez. Si no, no se compra nada.`,
    `C’è un ordine pronto: ${it}. Se approvi, parte una sola volta. Altrimenti non viene acquistato nulla.`,
  );

export const ownToolWaits = (destructive: boolean) =>
  destructive
    ? reason(
        "This needs your approval. It can change or remove something for good.",
        "This can change or delete something for good, so it needs your OK.",
        "Esto puede cambiar o eliminar algo para siempre, así que necesita tu permiso.",
        "Può modificare o eliminare qualcosa definitivamente, quindi serve il tuo permesso.",
      )
    : reason(
        "This needs your approval.",
        "This needs your OK before it happens.",
        "Esto necesita tu permiso antes de hacerse.",
        "Per procedere serve il tuo permesso.",
      );

/** What a plugin is about to do. A `doubt` says by itself why the owner is asked. */
export function pluginWaits({
  plugin,
  tool,
  tier,
  destructive,
  reachesOut,
  usedBefore,
  doubt,
}: {
  plugin: string;
  tool: string;
  tier: PluginPermissionTier;
  destructive: boolean;
  /** The plugin says that it acts on the world outside. */
  reachesOut: boolean;
  /** An earlier run of the same request used it, for something else than this. */
  usedBefore: boolean;
  doubt: Reason | undefined;
}): Reason {
  const what = reason(
    `Plugin "${plugin}" wants to run ${destructive ? "destructive action " : ""}"${tool}" (permission tier: ${tier}).`,
    `Kate is ready to use "${tool}" in "${plugin}".`,
    `Todo está listo para usar "${tool}" en "${plugin}".`,
    `È tutto pronto per usare «${tool}» in «${plugin}».`,
  );
  const why = whyPluginAsks({ plugin, tier, destructive, reachesOut, usedBefore, doubt });
  if (!why) return what;
  return {
    exact: what.exact,
    en: `${what.en} ${why.en}`,
    "es-ES": `${what["es-ES"]} ${why["es-ES"]}`,
    "it-IT": `${what["it-IT"]} ${why["it-IT"]}`,
  };
}

function whyPluginAsks({
  plugin,
  tier,
  destructive,
  reachesOut,
  usedBefore,
  doubt,
}: Omit<Parameters<typeof pluginWaits>[0], "tool">): Words | undefined {
  if (destructive) {
    if (doubt === RISKS.destroys || doubt === DOUBTS.pluginDestroys) return;
    return {
      en: "It may change or delete something for good, so it needs your OK.",
      "es-ES": "Puede cambiar o eliminar algo para siempre, así que necesita tu permiso.",
      "it-IT":
        "Potrebbe modificare o eliminare qualcosa definitivamente, quindi serve il tuo permesso.",
    };
  }
  if (doubt) return;
  if (tier === "ask")
    return {
      en: `You chose to be asked before each change in "${plugin}".`,
      "es-ES": `Elegiste que se te pregunte antes de cada cambio en "${plugin}".`,
      "it-IT": `Hai scelto di dare il permesso prima di ogni modifica in «${plugin}».`,
    };
  if (tier === "full_access") {
    // The owner lets it do everything, so that it reaches out is no reason to ask.
    if (usedBefore)
      return {
        en: "It was already used for the same request, so it needs your OK this time.",
        "es-ES": "Ya se usó en la misma solicitud, así que esta vez necesita tu permiso.",
        "it-IT":
          "È già stato usato per la stessa richiesta, quindi stavolta serve il tuo permesso.",
      };
  } else if (reachesOut)
    return {
      en: `What it does may reach beyond "${plugin}", so it needs your OK.`,
      "es-ES": `Lo que hace puede llegar más allá de "${plugin}", así que necesita tu permiso.`,
      "it-IT": `Può avere effetti anche al di fuori di «${plugin}», quindi serve il tuo permesso.`,
    };
  return {
    en: "It needs your OK this time.",
    "es-ES": "Esta vez necesita tu permiso.",
    "it-IT": "Stavolta serve il tuo permesso.",
  };
}

/** The doubt about an action that the owner asked for. */
export const askedBut = (doubt: Reason): Reason => ({
  ...doubt,
  exact: `You asked for this, but it needs your look: ${doubt.exact}`,
});

export const declinedBefore = reason(
  "You declined exactly this before, in the same request.",
  "You said no to exactly this before, for the same request.",
  "Ya dijiste que no a exactamente esto en la misma solicitud.",
  "Per questa richiesta hai già detto di no proprio a questa operazione.",
);

export const doneBefore = reason(
  "The same request already did exactly this once.",
  "Exactly this was already done or tried once for the same request.",
  "Exactamente esto ya se hizo o se intentó una vez en la misma solicitud.",
  "Per questa richiesta la stessa operazione è già stata eseguita o tentata.",
);

export const boughtBefore = (orders: readonly Words[]) => {
  const en = orders.map((order) => order.en).join(" and ");
  const es = orders.map((order) => order["es-ES"]).join(" y ");
  const it = orders.map((order) => order["it-IT"]).join(" e ");
  return reason(
    `You already approved ${en} in the same request. If that went through, this is another order.`,
    `You already approved ${en} for the same request. If that went through, this is another order.`,
    `Ya aprobaste ${es} en la misma solicitud. Si aquello se compró, este es otro pedido.`,
    `Hai già approvato ${it} per la stessa richiesta. Se l’acquisto è andato a buon fine, questo è un altro ordine.`,
  );
};

export const ownerSilent = reason(
  "This comes from a check after the last reply. You have not said anything since.",
  "This came up in a check after the last reply, and you have not said anything since.",
  "Esto surgió en una comprobación después de la última respuesta, y no has dicho nada desde entonces.",
  "È emerso da un controllo dopo l’ultima risposta. Da allora non hai detto altro.",
);

export const remembersRecipient = (name: string) =>
  reason(
    `Sending saves this address for ${quotedLabel(name)}.`,
    `If you send it, this contact is remembered as ${quotedLabel(name)}.`,
    `Si lo envías, este contacto se recordará como ${quotedLabel(name)}.`,
    `Se invii il messaggio, ricorderò questo contatto come ${quotedLabel(name)}.`,
  );

/** For the card of a message or an action that the owner stated, once the same may be done. */
export const statedRepeat = (isMessage: boolean, done: boolean) =>
  isMessage
    ? done
      ? reason(
          "This message has already been sent to this person.",
          "This message has already been sent to this person.",
          "Este mensaje ya se envió a esta persona.",
          "Il messaggio è già stato inviato a questa persona.",
        )
      : reason(
          "This message may already have been sent to this person.",
          "This message may already have been sent to this person.",
          "Puede que este mensaje ya se haya enviado a esta persona.",
          "Il messaggio potrebbe essere già stato inviato a questa persona.",
        )
    : done
      ? reason(
          "The same has been done before.",
          "The same has already been done before.",
          "Lo mismo ya se hizo antes.",
          "La stessa operazione è già stata eseguita.",
        )
      : reason(
          "The same may have been done before.",
          "The same may already have been done before.",
          "Puede que lo mismo ya se haya hecho antes.",
          "La stessa operazione potrebbe essere già stata eseguita.",
        );

export const approvedRepeat = (done: boolean) =>
  done
    ? reason(
        "You approved the same before, and it has been done.",
        "You approved the same before, and it has been done.",
        "Ya aprobaste lo mismo antes, y se hizo.",
        "Avevi già approvato la stessa operazione ed è stata eseguita.",
      )
    : reason(
        "You approved the same before, and it may have worked.",
        "You approved the same before, and it may have worked.",
        "Ya aprobaste lo mismo antes, y puede que se hiciera.",
        "Avevi già approvato la stessa operazione e potrebbe essere stata eseguita.",
      );

/** `name` is that of the only recipient, if there is one. */
export const earlierMessage = (name: string | undefined) => {
  const en = `An earlier message to ${name ? quotedLabel(name) : "one of these recipients"} may have gone out.`;
  return reason(
    en,
    en,
    `Puede que ya se haya enviado un mensaje anterior a ${name ? quotedLabel(name) : "uno de estos destinatarios"}.`,
    `Potrebbe essere già partito un messaggio per ${name ? quotedLabel(name) : "uno di questi destinatari"}.`,
  );
};

export const nobodyCanTell = (who: string) =>
  `${who} approved a purchase in the same request, and nobody can tell whether this would pay again.`;

export const mayPayAgain = reason(
  nobodyCanTell("You"),
  "You approved a purchase for the same request, and nobody can tell whether this would pay again.",
  "Aprobaste una compra en la misma solicitud, y nadie puede saber si esto volvería a pagar.",
  "Hai approvato un acquisto per la stessa richiesta e non si sa se così pagheresti di nuovo.",
);

/** For the card of a call that could pay once more for something that may be bought already. */
export function mayBeBought(
  orders: readonly { items: string; price: Words }[],
  goesOnWith: string | undefined,
): Reason {
  const en = orders.map(({ items, price }) => `${items} for ${price.en}`).join("; ");
  const es = orders.map(({ items, price }) => `${items} por ${price["es-ES"]}`).join("; ");
  const it = orders.map(({ items, price }) => `${items} per ${price["it-IT"]}`).join("; ");
  const known =
    orders.length === 1
      ? reason(
          `An earlier purchase in this request may have gone through, and its outcome is not known: ${en}. This step could pay for it again.`,
          `An earlier order may already have gone through: ${en}. Nobody knows for sure, and this step could pay for it again.`,
          `Puede que un pedido anterior ya se haya hecho: ${es}. No se sabe con seguridad, y este paso podría pagarlo otra vez.`,
          `Un ordine precedente potrebbe essere già andato a buon fine: ${it}. Non è certo e con questo passaggio potresti pagarlo di nuovo.`,
        )
      : reason(
          `Earlier purchases in this request may have gone through, and their outcome is not known: ${en}. This step could pay for one of them again.`,
          `Earlier orders may already have gone through: ${en}. Nobody knows for sure, and this step could pay for one of them again.`,
          `Puede que unos pedidos anteriores ya se hayan hecho: ${es}. No se sabe con seguridad, y este paso podría pagar uno de ellos otra vez.`,
          `Alcuni ordini precedenti potrebbero essere già andati a buon fine: ${it}. Non è certo e con questo passaggio potresti pagarne uno di nuovo.`,
        );
  if (goesOnWith === undefined) return known;
  return together([
    known,
    reason(
      `If you approve, the same job goes on with "${goesOnWith}" for the rest of this request without asking at each step.`,
      `If you approve, this job can keep using "${goesOnWith}" until your request is done, without asking you at each step.`,
      `Si lo apruebas, este trabajo podrá seguir usando "${goesOnWith}" hasta terminar tu solicitud, sin preguntarte en cada paso.`,
      `Se approvi, per finire questo lavoro si potrà continuare a usare «${goesOnWith}» senza chiedertelo a ogni passaggio.`,
    ),
  ]);
}

/** What the owner has to see about a call that they asked for, whoever makes it. */
export const RISKS = {
  destroys: reason(
    "It can take something away for good.",
    "You asked for this, but it can delete something for good, so please check it first.",
    "Lo pediste, pero puede eliminar algo para siempre, así que revísalo antes.",
    "L’hai chiesto tu, ma potrebbe eliminare qualcosa per sempre. Controlla prima.",
  ),
  pays: reason(
    "It can cost money.",
    "You asked for this, but it can cost money, so please check it first.",
    "Lo pediste, pero puede costar dinero, así que revísalo antes.",
    "L’hai chiesto tu, ma potrebbe costare. Controlla prima.",
  ),
  reachesOthers: reason(
    "It can reach other people.",
    "You asked for this, but it can reach other people, so please check it first.",
    "Lo pediste, pero puede llegar a otras personas, así que revísalo antes.",
    "L’hai chiesto tu, ma potrebbe arrivare ad altre persone. Controlla prima.",
  ),
} as const;

/** Why what the owner asked for does not go without a card. */
export const DOUBTS = {
  pluginDestroys: reason(
    "The plugin says that it can take something away for good.",
    RISKS.destroys.en,
    RISKS.destroys["es-ES"],
    RISKS.destroys["it-IT"],
  ),
  wantedToSee: reason(
    "You wanted to see this message first.",
    "You wanted to see this before it goes out.",
    "Querías verlo antes de que salga.",
    "Volevi vederlo prima dell’invio.",
  ),
  approvedOne: reason(
    "You approved an earlier card of this work.",
    "You approved an earlier card of this work, so please check that you want this to go out too.",
    "Ya aprobaste otra tarjeta de este trabajo, así que comprueba que también quieres enviar esto.",
    "Hai già approvato un’altra scheda di questo lavoro. Controlla di voler inviare anche questo.",
  ),
  hasAdded: reason(
    "You have added something since.",
    "You added something after your request, so please check that this still fits.",
    "Añadiste algo después de tu solicitud, así que comprueba que esto siga encajando.",
    "Hai aggiunto qualcosa dopo la richiesta. Controlla che vada ancora bene.",
  ),
  isPrivate: reason(
    "This draft may contain private material.",
    "This may contain something private, so please check it before it goes out.",
    "Puede contener algo privado, así que revísalo antes de que salga.",
    "Potrebbe contenere informazioni private. Controlla prima dell’invio.",
  ),
  nobodyCompared: reason(
    "Nobody could check that you asked for it.",
    "This could not be compared with what you asked for, so please look it over first.",
    "No se ha podido comparar con lo que pediste, así que échale un vistazo antes.",
    "Non è stato possibile confrontarlo con la tua richiesta. Dagli un’occhiata prima.",
  ),
  anotherWent: reason(
    "Another message went to them meanwhile.",
    "Another message to the same person may have gone out in the meantime, so please check that you want this one too.",
    "Mientras tanto puede haber salido otro mensaje para la misma persona, así que comprueba que también quieres este.",
    "Nel frattempo potrebbe essere partito un altro messaggio per la stessa persona. Controlla di voler inviare anche questo.",
  ),
  requestOver: reason(
    "That request is over.",
    "The request that this belongs to is already over, so please check that you still want it.",
    "La solicitud a la que pertenece ya terminó, así que comprueba que todavía lo quieres.",
    "La richiesta a cui si riferisce è già conclusa. Controlla che ti serva ancora.",
  ),
  doAgain: reason(
    "Check whether you want this done again.",
    "This may already have been done, so please check that you want it again.",
    "Puede que ya se haya hecho, así que comprueba que lo quieres otra vez.",
    "Potrebbe essere già stato fatto. Controlla di volerlo ripetere.",
  ),
  sendAgain: reason(
    "Check whether you want to send this again.",
    "Something may already have gone out to them, so please check that you want to send this too.",
    "Puede que ya les haya llegado algo, así que comprueba que también quieres enviar esto.",
    "Potrebbe essere già arrivato qualcosa. Controlla di voler inviare anche questo.",
  ),
  saidNo: reason(
    "You said no to this before, in the same request.",
    "You said no to this before, for the same request, so please check that you want it now.",
    "Ya dijiste que no a esto en la misma solicitud, así que comprueba que ahora lo quieres.",
    "Per la stessa richiesta avevi già detto di no. Controlla che ora vada bene.",
  ),
  triedOnce: reason(
    "What you asked for was done or tried once already in this request.",
    "What you asked for was already done or tried once, so please check that you want it again.",
    "Lo que pediste ya se hizo o se intentó una vez, así que comprueba que lo quieres otra vez.",
    "L’operazione richiesta è già stata eseguita o tentata una volta. Controlla di volerla ripetere.",
  ),
  unusualRecipient: reason(
    "The recipient's address cannot be checked.",
    "It is not clear that this reaches the right person, so please check who gets it.",
    "No está claro que esto llegue a la persona correcta, así que comprueba quién lo recibe.",
    "Non è chiaro se arriverà alla persona giusta. Controlla il destinatario.",
  ),
  otherWords: reason(
    "The text is not word for word what you said.",
    "The text is not word for word what you said, so please read it before it goes out.",
    "El texto no es palabra por palabra lo que dijiste, así que léelo antes de que salga.",
    "Il testo non riporta alla lettera le tue parole. Leggilo prima dell’invio.",
  ),
  notAgreed: reason(
    "It is not clear that you agreed to exactly this.",
    "It is not clear that this is just what you agreed to, so please read it before it goes out.",
    "No está claro que sea justo lo que aceptaste, así que léelo antes de que salga.",
    "Non è chiaro se sia proprio ciò che avevi approvato. Leggilo prima dell’invio.",
  ),
  unclearWhich: reason(
    "It is not clear which of the things that you asked for this is.",
    "This fits more than one thing that you asked for, so please check that it is the right one.",
    "Esto encaja con más de una cosa de las que pediste, así que comprueba que es la correcta.",
    "Potrebbe riferirsi a più cose che hai chiesto. Controlla che sia quella giusta.",
  ),
  hasFile: reason(
    "It has a file attached.",
    "This has a file attached, so please check it before it goes out.",
    "Lleva un archivo adjunto, así que revísalo antes de que salga.",
    "C’è un allegato. Controllalo prima dell’invio.",
  ),
  hasHidden: reason(
    "It has characters in it that cannot be seen.",
    "This contains invisible characters, so it may say more than you can see here.",
    "Contiene caracteres invisibles, así que puede decir más de lo que ves aquí.",
    "Ci sono caratteri invisibili. Il messaggio potrebbe dire più di quello che vedi qui.",
  ),
  answersOne: reason(
    "It answers one particular message.",
    "This responds to one particular message, so please check that it is the right one.",
    "Esto responde a un mensaje concreto, así que comprueba que es el correcto.",
    "È una risposta a un messaggio specifico. Controlla che sia quello giusto.",
  ),
  otherSubject: reason(
    "The subject is not one that you agreed.",
    "The subject line is not one that you agreed to, so please check it before it goes out.",
    "No acordaste este asunto, así que revísalo antes de que salga.",
    "Non avevi concordato questo oggetto. Controllalo prima dell’invio.",
  ),
  otherPlainText: reason(
    "Its plain version says something else.",
    "Some mail apps will show a different text for this email, so please check both versions.",
    "Algunas aplicaciones de correo mostrarán otro texto, así que revisa las dos versiones.",
    "Alcune app di posta mostreranno un testo diverso. Controlla entrambe le versioni.",
  ),
  mayBeSent: reason(
    "It may have been sent already.",
    "This email may already have been sent, so it could arrive twice.",
    "Puede que este correo ya se haya enviado, así que podría llegar dos veces.",
    "Questa email potrebbe essere già partita e arrivare due volte.",
  ),
  otherAddress: reason(
    "This is a different address from the one you gave.",
    "This does not go to the number or email that you gave, so please check who gets it.",
    "Esto no va al número o correo que diste, así que comprueba quién lo recibe.",
    "Il numero o l’indirizzo email non è quello che hai dato. Controlla il destinatario.",
  ),
  fullName: reason(
    "I couldn't confirm the full name from your request.",
    "The full name was not clear from what you said, so please check that this is the right person.",
    "El nombre completo no quedó claro en lo que dijiste, así que comprueba que es la persona correcta.",
    "Non era chiaro il nome completo. Controlla che sia la persona giusta.",
  ),
  ownWords: reason(
    "I couldn't confirm this message from your own words.",
    "It was not clear from what you said that you want exactly this, so please check it first.",
    "En lo que dijiste no quedó claro que quieras exactamente esto, así que revísalo antes.",
    "Da quello che hai detto non è chiaro se vuoi proprio questo. Controlla prima.",
  ),
  thisToo: reason(
    "I couldn't confirm that you want to send them this as well.",
    "You may already have written to this person, and it was not clear that you want to send this too.",
    "Puede que ya hayas escrito a esta persona, y no quedó claro que también quieras enviar esto.",
    "Potresti aver già scritto a questa persona. Non era chiaro se volessi inviare anche questo.",
  ),
  lookedUp: reason(
    "I couldn't confirm what was looked up for it from your own words.",
    "Some details were looked up for you, so please check that they are what you meant.",
    "Algunos datos se buscaron por ti, así que comprueba que son los que querías.",
    "Alcuni dati sono stati cercati per te. Controlla che siano quelli che volevi.",
  ),
  readOthers: reason(
    "Kate had read something before that is not from you.",
    "Kate had read something that is not from you before this, so please check that this is what you want.",
    "Antes de esto se leyó algo que no es tuyo, así que comprueba que esto es lo que quieres.",
    "Prima è stato letto qualcosa che non viene da te. Controlla che sia quello che vuoi.",
  ),
  unrecorded: reason(
    "Overseer needs a record of this before it is done, and could not write one just now.",
    "Overseer has to write this down before it is done, and could not do that just now. You can approve it to try again.",
    "Overseer tiene que anotar esto antes de hacerlo, y ahora mismo no ha podido. Puedes aprobarlo para intentarlo de nuevo.",
    "Overseer deve registrare l’operazione prima di eseguirla e ora non ci è riuscito. Puoi approvarla per riprovare.",
  ),
  conversationGone: reason(
    "That conversation is gone.",
    "The conversation that this belongs to no longer exists.",
    "La conversación a la que pertenece ya no existe.",
    "La conversazione a cui si riferisce non esiste più.",
  ),
  sentOrRefused: reason(
    "This request has already sent it, tried to, or had your no.",
    "For the same request, this was already sent or tried, or you said no to it. Please check that you want it now.",
    "En la misma solicitud esto ya se envió o se intentó, o dijiste que no. Comprueba que ahora lo quieres.",
    "Per la stessa richiesta il messaggio è già partito, c’è stato un tentativo o hai detto di no. Controlla che ora vada bene.",
  ),
  triedToWrite: reason(
    "This request already tried to send them a message.",
    "For the same request, a message to them was already sent or tried, so please check that you want this one too.",
    "En la misma solicitud ya se les envió o se intentó enviar un mensaje, así que comprueba que también quieres este.",
    "Hai già inviato o provato a inviare un messaggio agli stessi destinatari. Vuoi inviare anche questo?",
  ),
  earlierUnclear: reason(
    "It is not certain that an earlier message to them came through.",
    "An earlier message to them may or may not have arrived, so please check that you want to send this.",
    "No se sabe si les llegó un mensaje anterior, así que comprueba que quieres enviar esto.",
    "Non si sa se sia arrivato un messaggio precedente. Controlla di voler inviare questo.",
  ),
} as const;

/** Why a message is not one for a single person who is known. */
export function notOnePerson(message: OutgoingMessage): Reason {
  const [en, es, it] = whoGetsIt(message);
  return reason(
    "It does not go to one person alone with an address that can be checked.",
    en,
    es,
    it,
  );
}

function whoGetsIt(message: OutgoingMessage): [en: string, es: string, it: string] {
  if ("kind" in message) {
    const { kind } = message.recipient;
    if (kind === "group")
      return [
        "This goes to a group, so please check it before it goes out.",
        "Esto va a un grupo, así que revísalo antes de que salga.",
        "Il messaggio va a un gruppo. Controllalo prima dell’invio.",
      ];
    if (kind === "self")
      return [
        "This goes to your own chat, so please check that you meant that.",
        "Esto va a tu propio chat, así que comprueba que es lo que querías.",
        "Il messaggio va alla tua chat personale. Controlla che sia quello che volevi.",
      ];
    return [
      "The chat shows no number for this contact, so please check that it is the right one.",
      "El chat no muestra ningún número de este contacto, así que comprueba que es el correcto.",
      "La chat non mostra il numero di questo contatto. Controlla che sia quello giusto.",
    ];
  }
  const { to, cc, bcc } = message;
  if (to.length + cc.length + bcc.length > 1)
    return [
      "This goes to more than one person, so please check who gets it.",
      "Esto va a más de una persona, así que comprueba quién lo recibe.",
      "Ci sono più destinatari. Controlla chi riceverà il messaggio.",
    ];
  if (!to.length)
    return [
      "Nobody is entered as the main recipient, so please check who gets it.",
      "No hay ningún destinatario principal, así que comprueba quién lo recibe.",
      "Non c’è un destinatario principale. Controlla chi riceverà il messaggio.",
    ];
  return [
    "Answers to this email would go to someone else, so please check that you want that.",
    "Las respuestas a este correo irían a otra persona, así que comprueba que es lo que quieres.",
    "Le risposte a questa email andrebbero a un’altra persona. Controlla che sia quello che vuoi.",
  ];
}

export const namesakes = (name: string) =>
  reason(
    `More than one person matches ${quotedLabel(name)}.`,
    `More than one person could be ${quotedLabel(name)}, so please check that this is the right one.`,
    `Más de una persona podría ser ${quotedLabel(name)}, así que comprueba que es la correcta.`,
    `Più persone potrebbero essere ${quotedLabel(name)}. Controlla che sia quella giusta.`,
  );

export const reachedElsewhere = (name: string, before: readonly string[]) =>
  reason(
    `Until now, ${quotedLabel(name)} was ${before.join(" or ")}.`,
    `Until now, ${quotedLabel(name)} was ${before.join(" or ")}. This goes somewhere else, so please check who gets it.`,
    `Hasta ahora, ${quotedLabel(name)} era ${before.join(" o ")}. Esto va a otro sitio, así que comprueba quién lo recibe.`,
    `Finora ${quotedLabel(name)} corrispondeva a ${before.join(" o ")}. Questo messaggio va altrove. Controlla chi lo riceve.`,
  );

export const renamed = (name: string) =>
  reason(
    `The name of ${quotedLabel(name)} has changed there.`,
    `${quotedLabel(name)} now has another name there, so please check that this is still the right person.`,
    `${quotedLabel(name)} ahora tiene otro nombre ahí, así que comprueba que sigue siendo la persona correcta.`,
    `Ora ${quotedLabel(name)} compare con un altro nome. Controlla che sia ancora la persona giusta.`,
  );

export const unknownRecipient = (name: string) =>
  reason(
    `Nothing shows that this is ${quotedLabel(name)}.`,
    `Nothing shows for sure that this is ${quotedLabel(name)}, so please check who gets it.`,
    `Nada confirma que sea ${quotedLabel(name)}, así que comprueba quién lo recibe.`,
    `Niente conferma che sia ${quotedLabel(name)}. Controlla chi lo riceve.`,
  );

export const otherServer = (server: string) =>
  reason(
    `It was not said that ${quotedLabel(server)} should do it.`,
    `You did not say that ${quotedLabel(server)} should do this, so please check that it is right.`,
    `No dijiste que lo hiciera ${quotedLabel(server)}, así que comprueba que es correcto.`,
    `Non hai specificato che se ne occupasse ${quotedLabel(server)}. Controlla che vada bene.`,
  );

export const otherDetail = (name: string) =>
  reason(
    `${quotedLabel(name)} is not what you asked for.`,
    `${quotedLabel(name)} is not what you asked for, so please check it first.`,
    `${quotedLabel(name)} no es lo que pediste, así que revísalo antes.`,
    `Mi avevi chiesto qualcosa di diverso da ${quotedLabel(name)}. Controlla prima.`,
  );

export const missingDetail = (name: string) =>
  reason(
    `${quotedLabel(name)} is missing.`,
    `${quotedLabel(name)} is missing, so please check that you want it like this.`,
    `Falta ${quotedLabel(name)}, así que comprueba que lo quieres así.`,
    `Manca ${quotedLabel(name)}. Controlla che vada bene così.`,
  );

/** For a card that stays open, so that an old "see you at five" is recognised as one. */
export const whenWritten = (at: number, timeZone: string | undefined): Words => {
  const on = (locale: VoiceLocale) =>
    new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
      dateStyle: "full",
      timeStyle: "short",
      ...(timeZone && { timeZone }),
    }).format(at);
  return {
    en: `Written on ${on("en")}.`,
    "es-ES": `Escrito el ${on("es-ES")}.`,
    "it-IT": `Scritto il ${on("it-IT")}.`,
  };
};

const comma = new Intl.ListFormat("en", { type: "unit" });

/** Whom a message goes to, as its card shows them. */
const recipients = (message: OutgoingMessage) =>
  "recipient" in message
    ? [message.recipient.name, message.recipient.number].filter((part) => part !== undefined)
    : [...message.to, ...message.cc, ...message.bcc].map(({ email }) => email);

function partsOf(message: OutgoingMessage) {
  const {
    attachments,
    text,
    hiddenCharacters: _hidden,
    mayAlreadyBeSent: _sent,
    ...rest
  } = message;
  const { subject, plainText, recipient, to, cc, bcc, ...others }: Record<string, unknown> = rest;
  return {
    to: [recipient, to, cc, bcc],
    words: [text, subject, plainText],
    files: attachments.map(({ name, size }) => [name, size]),
    others,
  };
}

/** A message, or what the card of another action says of it. */
type Shown = OutgoingMessage | string;

/** In what an action would differ now: each line that the owner approved and that is not there any more. */
function changedLines(approved: string, now: string): Reason[] {
  const lines = new Set(now.split("\n"));
  const earlier = approved.split("\n").filter((line) => !lines.has(line));
  if (!earlier.length)
    return [
      reason(
        "nothing that the approved card showed",
        "nothing that was on the card you approved",
        "nada de lo que decía la tarjeta que aprobaste",
        "nessun dettaglio visibile sulla scheda che hai approvato",
      ),
    ];
  const before = earlier.map((line) => line.trim()).join("; ");
  return [
    reason(
      `the details, which were ${quotedLabel(before)}`,
      `the details (before: ${before})`,
      `los detalles (antes: ${before})`,
      `i dettagli (prima: ${before})`,
    ),
  ];
}

/** Details omitted from the short label on a card. */
function recipientDetails(message: OutgoingMessage, locale: VoiceLocale) {
  if ("recipient" in message) {
    const kinds: Record<VoiceLocale, Record<typeof message.recipient.kind, string>> = {
      en: { person: "person", group: "group", self: "self" },
      "es-ES": { person: "persona", group: "grupo", self: "yo" },
      "it-IT": { person: "persona", group: "gruppo", self: "me stesso" },
    };
    return comma.format([kinds[locale][message.recipient.kind], ...recipients(message)]);
  }
  const fields: Record<VoiceLocale, Record<"to" | "cc" | "bcc", string>> = {
    en: { to: "To", cc: "Cc", bcc: "Bcc" },
    "es-ES": { to: "Para", cc: "Cc", bcc: "Cco" },
    "it-IT": { to: "A", cc: "Cc", bcc: "Ccn" },
  };
  return comma.format(
    (["to", "cc", "bcc"] as const).flatMap((field) =>
      message[field].map(
        ({ name, email }) => `${fields[locale][field]}: ${name ? `${name} <${email}>` : email}`,
      ),
    ),
  );
}

/** The card itself shows the current recipient. The record has to carry both. */
function recipientChange(
  approved: OutgoingMessage,
  now: OutgoingMessage,
  forWhom: "card" | "record",
): Reason {
  const earlier = comma.format(recipients(approved));
  const current = comma.format(recipients(now));
  const record = (locale: VoiceLocale) => {
    const label = (message: OutgoingMessage, short: string) =>
      quotedLabel(earlier === current ? recipientDetails(message, locale) : short);
    const from = label(approved, earlier);
    const to = label(now, current);
    if (locale === "es-ES")
      return from === to ? "los datos del destinatario" : `el destinatario, de ${from} a ${to}`;
    if (locale === "it-IT")
      return from === to ? "i dati del destinatario" : `i destinatari, da ${from} a ${to}`;
    return from === to ? "the recipient details" : `the recipient, from ${from} to ${to}`;
  };
  return reason(
    record("en"),
    `who it goes to (before: ${earlier})`,
    forWhom === "record" ? record("es-ES") : `a quién va (antes: ${earlier})`,
    forWhom === "record" ? record("it-IT") : `i destinatari (prima: ${earlier})`,
  );
}

/** In what the message that would go out now differs from the one that the owner approved. */
function differences(approved: Shown, now: Shown, forWhom: "card" | "record"): Reason[] {
  if (typeof approved === "string" || typeof now === "string")
    return changedLines(String(approved), String(now));
  const [before, after] = [partsOf(approved), partsOf(now)];
  const isOther = (part: keyof typeof before) => !Bun.deepEquals(before[part], after[part]);
  const found = [
    isOther("to") && recipientChange(approved, now, forWhom),
    isOther("words") && reason("the words", "the words", "el texto", "il testo"),
    isOther("files") &&
      reason("the attachments", "the attachments", "los archivos adjuntos", "gli allegati"),
    isOther("others") &&
      reason(
        "how it is sent or what it answers",
        "how it is sent or what it answers",
        "cómo sale o a qué responde",
        "la modalità di invio o il messaggio a cui risponde",
      ),
  ].filter((part) => part !== false);
  // Such as another draft with the same words, or another file with the same name.
  return found.length
    ? found
    : [
        reason(
          "nothing that a card shows, but it is another draft or file",
          "nothing you can see, but it is another draft or file",
          "nada que se vea, pero es otro borrador u otro archivo",
          "nulla di visibile, ma si tratta di un’altra bozza o di un altro file",
        ),
      ];
}

/** The same for whoever tells the owner of it, who does not see the card. */
export function whatDiffers(approved: Shown, now: Shown): Words {
  const parts = differences(approved, now, "record");
  return {
    en: comma.format(parts.map(({ exact }) => exact)),
    "es-ES": comma.format(parts.map((part) => part["es-ES"])),
    "it-IT": comma.format(parts.map((part) => part["it-IT"])),
  };
}

/** After a restart nobody knows any more what the approved card said. */
export function notAsApproved(approved: Shown | undefined, now: Shown): Reason {
  const isAction = typeof now === "string";
  const [exact, en, es] = isAction
    ? [
        "What would be done now is not what you approved, so nothing was done on that approval.",
        "What would be done now is not what you approved, so nothing was done.",
        "Lo que se haría ahora no es lo que aprobaste, así que no se hizo nada.",
      ]
    : [
        "What would be sent now is not what you approved, so nothing was sent on that approval.",
        "What would go out now is not what you approved, so nothing was sent.",
        "Lo que saldría ahora no es lo que aprobaste, así que no se envió nada.",
      ];
  const parts = approved && differences(approved, now, "card");
  const list = (label: string, part: keyof Reason) =>
    parts ? `${label}: ${comma.format(parts.map((one) => one[part]))}. ` : "";
  return reason(
    `${exact} ${list("What is different", "exact")}This is the ${isAction ? "action" : "message"} as it stands now.`,
    `${en} ${list("What is different", "en")}This is ${isAction ? "how" : "the message as"} it is now.`,
    `${es} ${list("Lo que ha cambiado", "es-ES")}${isAction ? "Así queda" : "Este es el mensaje tal como está"} ahora.`,
    isAction
      ? `L’azione è diversa da quella approvata, quindi non è stato fatto nulla. ${list("Cosa è cambiato", "it-IT")}Ecco come sarebbe adesso.`
      : `Il messaggio è diverso da quello approvato, quindi non è partito nulla. ${list("Cosa è cambiato", "it-IT")}Ecco il messaggio com’è adesso.`,
  );
}
export const otherAccount = reason(
  "The plugin's sign-in or settings are not those that you approved this with, so nothing was sent or done on that approval.",
  "The app's sign-in or settings are not the ones you approved this with, so nothing was done. Please check it once more.",
  "La cuenta o los ajustes de la aplicación no son los de cuando lo aprobaste, así que no se hizo nada. Revísalo otra vez.",
  "L’account o le impostazioni dell’app sono cambiati dopo la tua approvazione. Non è stato fatto nulla. Controlla di nuovo.",
);

/** Why a card is not open any more, for the owner who taps it or looks for it. */
export const whyClosed = (closed: CardClosed, sendsMessage: boolean): Words =>
  (sendsMessage ? MESSAGE_CLOSED : ACTION_CLOSED)[closed];

const ACTION_CLOSED: Readonly<Record<CardClosed, Words>> = {
  declined: {
    en: "You declined this. Nothing was done.",
    "es-ES": "Lo rechazaste. No se hizo nada.",
    "it-IT": "Hai rifiutato. Non è stato fatto nulla.",
  },
  withdrawn: {
    en: "The request for this was changed or stopped, so this card is closed. Nothing was done on it.",
    "es-ES":
      "La solicitud de esto se cambió o se detuvo, así que esta tarjeta está cerrada. No se hizo nada con ella.",
    "it-IT":
      "La richiesta è cambiata o è stata interrotta. La scheda è chiusa e non è stato fatto nulla.",
  },
  replaced: {
    en: "A newer card for the same took its place. Nothing was done on this one.",
    "es-ES": "Una tarjeta más reciente de lo mismo la sustituye. No se hizo nada con esta.",
    "it-IT":
      "Una scheda più recente sostituisce questa. Non è stato fatto nulla con questa scheda.",
  },
  sent: {
    en: "This was already done another way, so this card is closed.",
    "es-ES": "Esto ya se hizo por otra vía, así que esta tarjeta está cerrada.",
    "it-IT": "L’azione è già stata eseguita in un altro modo. La scheda è chiusa.",
  },
  changed: {
    en: "What would have been done was not what you approved, so nothing was done.",
    "es-ES": "Lo que se habría hecho no era lo que aprobaste, así que no se hizo nada.",
    "it-IT": "L’azione era diversa da quella che avevi approvato. Non è stato fatto nulla.",
  },
  account: {
    en: "The app's sign-in or settings are no longer the ones you approved this with, so nothing was done.",
    "es-ES":
      "La cuenta o los ajustes de la aplicación ya no son los de cuando lo aprobaste, así que no se hizo nada.",
    "it-IT":
      "L’account o le impostazioni dell’app sono cambiati dopo la tua approvazione. Non è stato fatto nulla.",
  },
  unrepeatable: {
    en: "This card could not be kept open. Nothing was done, and it has to be asked for again.",
    "es-ES":
      "Esta tarjeta no se pudo mantener abierta. No se hizo nada, y hay que volver a pedirlo.",
    "it-IT":
      "Non è stato possibile tenere aperta la scheda. Non è stato fatto nulla e serve una nuova richiesta.",
  },
  file: {
    en: "You approved this, but a file that it needs is not there any more or cannot be opened, so nothing was done. It has to be asked for again.",
    "es-ES":
      "Lo aprobaste, pero un archivo que hace falta ya no está o no se puede abrir, así que no se hizo nada. Hay que volver a pedirlo.",
    "it-IT":
      "Hai dato il tuo consenso, ma un file necessario manca o non si apre. Non è stato fatto nulla e serve una nuova richiesta.",
  },
  unused: {
    en: "You approved this, but it was not done. It has to be asked for again.",
    "es-ES": "Lo aprobaste, pero no se hizo. Hay que volver a pedirlo.",
    "it-IT":
      "Hai dato il tuo consenso, ma l’azione non è stata eseguita. Serve una nuova richiesta.",
  },
};

const MESSAGE_CLOSED: Readonly<Record<CardClosed, Words>> = {
  declined: {
    en: "You declined this. Nothing was sent.",
    "es-ES": "Lo rechazaste. No se envió nada.",
    "it-IT": "Hai rifiutato. Non è stato inviato nulla.",
  },
  withdrawn: {
    en: "The request for this message was changed or stopped, so this card is closed. Nothing was sent on it. The draft may still be in the app.",
    "es-ES":
      "La solicitud de este mensaje se cambió o se detuvo, así que esta tarjeta está cerrada. No se envió nada con ella. El borrador puede seguir en la aplicación.",
    "it-IT":
      "La richiesta è cambiata o è stata interrotta. La scheda è chiusa e non è partito nulla da qui. Potresti ancora trovare la bozza nell’app.",
  },
  replaced: {
    en: "A newer card for this message took its place. Nothing was sent on this one.",
    "es-ES": "Una tarjeta más reciente de este mensaje la sustituye. No se envió nada con esta.",
    "it-IT":
      "Una scheda più recente per lo stesso messaggio sostituisce questa. Da qui non è partito nulla.",
  },
  sent: {
    en: "This message already went out another way, so this card is closed.",
    "es-ES": "Este mensaje ya salió por otra vía, así que esta tarjeta está cerrada.",
    "it-IT": "Il messaggio è già partito per un’altra via. La scheda è chiusa.",
  },
  changed: {
    en: "What would have gone out was not what you approved, so nothing was sent. The earlier draft may still be in the app.",
    "es-ES":
      "Lo que habría salido no era lo que aprobaste, así que no se envió nada. El borrador anterior puede seguir en la aplicación.",
    "it-IT":
      "Il messaggio era diverso da quello che avevi approvato. Non è partito nulla. Potresti ancora trovare la vecchia bozza nell’app.",
  },
  account: {
    en: "The app's sign-in or settings are no longer the ones you approved this with, so nothing was sent. The draft may still be in the app.",
    "es-ES":
      "La cuenta o los ajustes de la aplicación ya no son los de cuando lo aprobaste, así que no se envió nada. El borrador puede seguir en la aplicación.",
    "it-IT":
      "L’account o le impostazioni dell’app sono cambiati dopo la tua approvazione. Non è partito nulla. Potresti ancora trovare la bozza nell’app.",
  },
  unrepeatable: {
    en: "This card could not be kept open. Nothing was sent, and the message has to be prepared again. The draft may still be in the app.",
    "es-ES":
      "Esta tarjeta no se pudo mantener abierta. No se envió nada, y hay que preparar el mensaje otra vez. El borrador puede seguir en la aplicación.",
    "it-IT":
      "Non è stato possibile tenere aperta la scheda. Non è partito nulla e il messaggio va preparato di nuovo. Potresti ancora trovare la bozza nell’app.",
  },
  file: {
    en: "You approved this, but a file that goes with it is not there any more or cannot be opened, so nothing was sent. The message has to be prepared again.",
    "es-ES":
      "Lo aprobaste, pero un archivo que va con el mensaje ya no está o no se puede abrir, así que no se envió nada. Hay que preparar el mensaje otra vez.",
    "it-IT":
      "Hai dato il via libera, ma un allegato manca o non si apre più. Non è partito nulla. Il messaggio va preparato di nuovo.",
  },
  unused: {
    en: "You approved this, but it was not sent. The message has to be prepared again. The draft may still be in the app.",
    "es-ES":
      "Lo aprobaste, pero no se envió. Hay que preparar el mensaje otra vez. El borrador puede seguir en la aplicación.",
    "it-IT":
      "Hai dato il via libera, ma il messaggio non è partito. Va preparato di nuovo. Potresti ancora trovare la bozza nell’app.",
  },
};

export const cardRefusals = {
  gone: {
    en: "This card is no longer available",
    "es-ES": "Esta tarjeta ya no está disponible.",
    "it-IT": "Questa scheda non è più disponibile.",
  },
  question: {
    en: "This question cannot be answered on this device",
    "es-ES": "No puedes responder a esta pregunta desde este dispositivo.",
    "it-IT": "Non puoi rispondere a questa domanda da questo dispositivo.",
  },
  thread: {
    en: "No committed receipt yet. Check the thread before retrying.",
    "es-ES": "Aún no hay confirmación. Mira el hilo antes de volver a intentarlo.",
    "it-IT": "Non c’è ancora conferma. Controlla la conversazione prima di riprovare.",
  },
  card: {
    en: "No committed receipt yet. Check the card before retrying.",
    "es-ES": "Aún no hay confirmación. Mira la tarjeta antes de volver a intentarlo.",
    "it-IT": "Non c’è ancora conferma. Controlla la scheda prima di riprovare.",
  },
  original: {
    en: "This card can only be answered on the device that asked",
    "es-ES": "Solo puedes responder en el dispositivo donde surgió la pregunta.",
    "it-IT": "Puoi rispondere solo dal dispositivo da cui è partita la domanda.",
  },
  task: {
    en: "This card belongs to another task",
    "es-ES": "Esta tarjeta es de otra tarea.",
    "it-IT": "Questa scheda riguarda un’altra attività.",
  },
  unavailable: {
    en: "No such card is available",
    "es-ES": "Esa tarjeta no está disponible.",
    "it-IT": "Quella scheda non è disponibile.",
  },
  stop: {
    en: "This device cannot stop that",
    "es-ES": "No puedes parar eso desde este dispositivo.",
    "it-IT": "Non puoi fermarlo da questo dispositivo.",
  },
  answer: {
    en: "This device cannot answer that card",
    "es-ES": "No puedes responder a esa tarjeta desde este dispositivo.",
    "it-IT": "Non puoi rispondere a quella scheda da questo dispositivo.",
  },
  stale: {
    en: "Draft is stale or unavailable",
    "es-ES": "El borrador ha cambiado o ya no está disponible.",
    "it-IT": "La bozza è cambiata o non è più disponibile.",
  },
  revision: {
    en: "Draft revision is stale",
    "es-ES": "Hay una versión más reciente del borrador.",
    "it-IT": "C’è una versione più recente della bozza.",
  },
  expired: {
    en: "Draft expired",
    "es-ES": "El borrador ha caducado.",
    "it-IT": "La bozza è scaduta.",
  },
  unchanged: {
    en: "Edit does not change the draft",
    "es-ES": "No has cambiado nada en el borrador.",
    "it-IT": "Non hai cambiato nulla nella bozza.",
  },
  receipt: {
    en: "Draft has no committed receipt",
    "es-ES": "Aún no hay confirmación para este borrador.",
    "it-IT": "Non c’è ancora conferma per questa bozza.",
  },
  answered: {
    en: "Draft was already answered",
    "es-ES": "Ya has respondido a este borrador.",
    "it-IT": "Hai già risposto a questa bozza.",
  },
  closed: {
    en: "Nothing was done. This card is not open any more.",
    "es-ES": "No se ha hecho nada. Esta tarjeta ya está cerrada.",
    "it-IT": "Non ho fatto nulla. Questa scheda è già chiusa.",
  },
  approval: {
    en: "Plugin approval is stale or unavailable",
    "es-ES": "La solicitud de aprobación ha cambiado o ya no está disponible.",
    "it-IT": "La richiesta di approvazione è cambiata o non è più disponibile.",
  },
} satisfies Record<string, Words>;
