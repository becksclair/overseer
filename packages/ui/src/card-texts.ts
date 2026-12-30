import {
  type CardDecision,
  type ConversationDevice,
  defineLocaleCatalog,
  forLocale,
  type VoiceLocale,
} from "@overseer/protocol";

type Place = Omit<ConversationDevice, "sessionId"> | undefined;
type Unit = "day" | "hour" | "second";

const EN = {
  offline: "Offline. Messages will send when you reconnect.",
  offlineImage: "Image available when connected",
  buttons: { deny: "Deny", approve: "Allow once" },
  sending: { deny: "Don't send", approve: "Send" },
  buying: { deny: "Don't buy", approve: "Buy" },
  expired: "Approval expired.",
  unconfirmed: "The decision could not be confirmed.",
  pluginAction: "Confirm plugin action",
  destructiveAction: "Confirm destructive plugin action",
  plugin: "Plugin",
  server: "Server",
  action: "Action",
  details: "Details",
  sendEmail: "Send this email?",
  sendMessage: (service: string) => `Send this ${service} message?`,
  sendReaction: (service: string) => `Send this ${service} reaction?`,
  emailMayArriveTwice:
    "An earlier try to send this may have worked. Check Sent first, or it could arrive twice.",
  chatMayArriveTwice:
    "An earlier try to send this may have worked. Check the chat first, or it could arrive twice.",
  hiddenInEmail: "This email contains invisible characters that can't be shown here.",
  hiddenInMessage: "This message contains invisible characters that can't be shown here.",
  from: "From",
  to: "To",
  cc: "Cc",
  bcc: "Bcc",
  repliesTo: "Replies go to",
  subject: "Subject",
  noSubject: "(none)",
  attached: "Attached",
  emailText: "Email text",
  noText: "(no text)",
  plainTextNote: "Mail apps that show plain text will show this version instead:",
  plainText: "Plain text version",
  group: "Group",
  replyTo: "Reply to",
  reactsTo: "Reacts to",
  disappears: "Disappears",
  after: (time: string) => `after ${time}`,
  reaction: "Reaction",
  messageText: "Message text",
  previewOf: (name: string) => `Preview of ${name}`,
  noPicture: "Couldn’t show the picture.",
  noVideo: "Couldn’t load the video.",
  unplayable: "This device can’t play the video.",
  tryAgain: "Try again",
  loading: "Loading…",
  playVideo: "Play video",
  play: (name: string) => `Play ${name}`,
  asked: (place: string) => `Asked ${place}`,
  away: "Not connected right now. You can answer as soon as the connection is back.",
  gone: "This is not open any more.",
  close: "Close",
  waitsElsewhere: "Waits elsewhere",
  waitsThere: (place: string) => `Waiting for your answer ${place}`,
  secretThere: (place: string) =>
    `You opened something secret there, and this can repeat it. That is why you can read and answer it only ${place}.`,
  closedThere: "Overseer is not open there now.",
  notArrived: "Your answer did not arrive. Please answer again.",
  uncertain:
    "Overseer has not confirmed your answer. You can answer again. Only the first answer counts.",
  notConnected: "Not connected right now. Try again in a moment.",
  notRecorded: "No approval decision was recorded. Ask for a fresh approval.",
  unverified: {
    pause: "Could not verify the pause. Check the reminder before trying again.",
    create:
      "Could not verify whether the reminder was created. Check your reminders before asking again.",
    move: "Could not verify whether the reminder was moved. Check your reminders before asking again.",
    tool: "Could not verify the approval decision. Check the watch rule before trying again.",
  },
  onItsWay: "An answer to this is on its way already.",
  notSent: "The answer could not be sent.",
  stop: (name: string) => `Stop ${name}`,
  pause: (name: string) => `Pause ${name}`,
  noAudio: "Couldn’t load the audio.",
  audioStopped: "Couldn’t play. Tap to retry.",
  approval: "Approval",
  approvalNeeded: "Approval needed",
  question: "Question",
  asksYou: (name: string) => `${name} has a question`,
  chooseAtLeast: (count: number) => `Choose at least ${count}.`,
  otherAnswer: "Other answer",
  yourAnswer: "Your answer",
  sendAnswer: "Send answer",
  draft: {
    title: "Message draft",
    review: "Review message",
    address: "Address",
    channel: "Channel",
    message: "Message",
    invalid: {
      subject: (problem: string) => `Subject: ${problem}`,
      body: (problem: string) => `Message: ${problem}`,
    },
    notUpdated: "The draft could not be updated.",
    notRecorded: "Nothing was recorded for this draft. Review it again before sending.",
    unverified: "Could not verify the draft. Check the conversation before sending again.",
    unsaved: "What you typed here was not in it",
    discardText: "Discard text",
    changedMeanwhile:
      "The draft was changed while you were typing. Your text is still here. Saving it replaces this version:",
    discardEdits: "Discard edits",
    saveEdits: "Save edits",
    waiting: "Waiting for the outcome…",
    expired: "Draft expired. Nothing was sent.",
    cancel: "Cancel",
    edit: "Edit",
    send: "Send",
    notOpen: "This draft is not open here right now.",
    outcomes: {
      sent: "Message sent.",
      cancelled: "Message cancelled. Nothing was sent.",
      failed: "The message was not sent.",
      indeterminate: "Send outcome unknown. Check the conversation before sending again.",
    },
  },
  reminder: {
    name: "Reminder",
    created: "Created",
    sameTitle: (count: number) =>
      count === 1
        ? "1 other reminder has this title."
        : `${count} other reminders have this title.`,
  },
  createReminder: {
    title: "Create reminder",
    when: "When",
    firesOnce: "It fires once. A reminder that has fired can't be taken back.",
    outcomes: {
      created: "Reminder created.",
      elapsed: "That time passed before you answered, so no reminder was created.",
      denied: "No reminder created.",
      failed: "The reminder could not be created.",
      indeterminate: "Outcome unknown. Check your reminders before asking again.",
    },
  },
  moveReminder: {
    title: "Move reminder",
    from: "From",
    to: "To",
    firesOnce: "It fires once, at the new time, instead of the old one.",
    outcomes: {
      moved: "Reminder moved.",
      elapsed: "The new time passed before you answered, so the reminder was not moved.",
      stale: "The reminder changed or came due before you answered, so it was not moved.",
      absent: "That reminder no longer exists.",
      denied: "Reminder not moved.",
      failed: "The reminder could not be moved.",
      indeterminate: "Outcome unknown. Check the reminder before trying again.",
    },
  },
  pauseReminder: {
    title: "Pause reminder",
    next: "Next",
    repeats: "Repeats",
    kinds: {
      recurring:
        "Pausing stops every future occurrence until you resume it under Paused reminders.",
      once: "Pausing stops this reminder from firing. You can resume it under Paused reminders until its time passes; after that, create a new one.",
    },
    buttons: { deny: "Keep", approve: "Pause" },
    outcomes: {
      paused: "Reminder paused.",
      stale: "The reminder changed or came due, so it was not paused.",
      absent: "The reminder no longer exists.",
      denied: "Reminder kept.",
      failed: "The reminder could not be paused.",
      indeterminate: "Pause outcome unknown. Check the reminder before trying again.",
    },
  },
  place: (device: Place) =>
    device?.name
      ? `on ${device.name}`
      : {
          desktop: "on your computer",
          phone: "on your phone",
          ipad: "on your iPad",
          watch: "on your watch",
          other: "on another device",
        }[device?.kind ?? "other"],
  /** `at` is where, with a space before it, or nothing if that was here. */
  decided: (at: string): Record<CardDecision["outcome"], string> => ({
    approved: `Approved${at}.`,
    declined: `Declined${at}.`,
    answered: `Answered${at}.`,
    sending: `Approved${at}. It is being sent.`,
    sent: `Approved${at} and sent.`,
    cancelled: `Cancelled${at}. Nothing was sent.`,
    failed: `Approved${at}, but it did not work.`,
    uncertain: `Approved${at}. Nobody knows whether it worked, so check before you ask again.`,
    closed: "This ended without your answer. Nothing was done.",
  }),
};
export type CardTexts = typeof EN;

const ES: CardTexts = {
  offline: "Sin conexión. Los mensajes se enviarán al reconectar.",
  offlineImage: "La imagen se mostrará al reconectar",
  buttons: { deny: "Denegar", approve: "Permitir una vez" },
  sending: { deny: "No enviar", approve: "Enviar" },
  buying: { deny: "No comprar", approve: "Comprar" },
  expired: "La aprobación ha caducado.",
  unconfirmed: "No se ha podido confirmar la decisión.",
  pluginAction: "Confirma la acción del plugin",
  destructiveAction: "Confirma la acción destructiva del plugin",
  plugin: "Plugin",
  server: "Servidor",
  action: "Acción",
  details: "Detalles",
  sendEmail: "¿Enviar este correo?",
  sendMessage: (service) => `¿Enviar este mensaje de ${service}?`,
  sendReaction: (service) => `¿Enviar esta reacción de ${service}?`,
  emailMayArriveTwice:
    "Puede que un intento anterior de enviarlo funcionara. Mira antes en Enviados, o podría llegar dos veces.",
  chatMayArriveTwice:
    "Puede que un intento anterior de enviarlo funcionara. Mira antes en el chat, o podría llegar dos veces.",
  hiddenInEmail: "Este correo contiene caracteres invisibles que no se pueden mostrar aquí.",
  hiddenInMessage: "Este mensaje contiene caracteres invisibles que no se pueden mostrar aquí.",
  from: "De",
  to: "Para",
  cc: "CC",
  bcc: "CCO",
  repliesTo: "Las respuestas van a",
  subject: "Asunto",
  noSubject: "(sin asunto)",
  attached: "Adjuntos",
  emailText: "Texto del correo",
  noText: "(sin texto)",
  plainTextNote: "Las apps de correo que muestran texto sin formato enseñarán esta versión:",
  plainText: "Versión en texto sin formato",
  group: "Grupo",
  replyTo: "Responde a",
  reactsTo: "Reacciona a",
  disappears: "Desaparece",
  after: (time) => `después de ${time}`,
  reaction: "Reacción",
  messageText: "Texto del mensaje",
  previewOf: (name) => `Vista previa de ${name}`,
  noPicture: "No se ha podido mostrar la imagen.",
  noVideo: "No se ha podido cargar el vídeo.",
  unplayable: "Este dispositivo no puede reproducir el vídeo.",
  tryAgain: "Reintentar",
  loading: "Cargando…",
  playVideo: "Ver el vídeo",
  play: (name) => `Reproducir ${name}`,
  asked: (place) => `Pedido ${place}`,
  away: "Ahora no hay conexión. Podrás responder en cuanto vuelva.",
  gone: "Esto ya no está abierto.",
  close: "Cerrar",
  waitsElsewhere: "Espera en otro sitio",
  waitsThere: (place) => `Espera tu respuesta ${place}`,
  secretThere: (place) =>
    `Ahí abriste algo secreto, y esto puede repetirlo. Por eso solo puedes leerlo y responder ${place}.`,
  closedThere: "Ahora mismo Overseer no está abierto ahí.",
  notArrived: "Tu respuesta no ha llegado. Vuelve a responder.",
  uncertain:
    "Overseer no ha confirmado tu respuesta. Puedes volver a responder. Solo cuenta la primera respuesta.",
  notConnected: "Ahora no hay conexión. Vuelve a intentarlo en un momento.",
  notRecorded: "No ha quedado registrada ninguna decisión. Pide una aprobación nueva.",
  unverified: {
    pause: "No se ha podido comprobar la pausa. Mira el recordatorio antes de volver a intentarlo.",
    create:
      "No se ha podido comprobar si se ha creado. Mira tus recordatorios antes de volver a pedirlo.",
    move: "No se ha podido comprobar si se ha cambiado. Mira tus recordatorios antes de volver a pedirlo.",
    tool: "No se ha podido comprobar la decisión. Mira la regla de aviso antes de volver a intentarlo.",
  },
  onItsWay: "Ya hay una respuesta en camino.",
  notSent: "No se ha podido enviar la respuesta.",
  stop: (name) => `Detener ${name}`,
  pause: (name) => `Pausar ${name}`,
  noAudio: "No se ha podido cargar el audio.",
  audioStopped: "No se ha podido reproducir. Toca para reintentar.",
  approval: "Aprobación",
  approvalNeeded: "Hace falta tu aprobación",
  question: "Pregunta",
  asksYou: (name) => `${name} tiene una pregunta`,
  chooseAtLeast: (count) => `Elige al menos ${count}.`,
  otherAnswer: "Otra respuesta",
  yourAnswer: "Tu respuesta",
  sendAnswer: "Enviar respuesta",
  draft: {
    title: "Borrador del mensaje",
    review: "Revisa el mensaje",
    address: "Dirección",
    channel: "Canal",
    message: "Mensaje",
    invalid: {
      subject: () =>
        "Asunto: escríbelo en una sola línea de hasta 500 caracteres, sin tabulaciones, caracteres ocultos ni espacios al principio o al final.",
      body: () =>
        "Mensaje: escribe un texto visible de hasta 20 000 caracteres, sin caracteres ocultos.",
    },
    notUpdated: "No se ha podido actualizar el borrador.",
    notRecorded:
      "No ha quedado nada registrado de este borrador. Revísalo otra vez antes de enviarlo.",
    unverified:
      "No se ha podido comprobar el borrador. Mira la conversación antes de volver a enviarlo.",
    unsaved: "Lo que escribiste aquí no estaba incluido",
    discardText: "Descartar el texto",
    changedMeanwhile:
      "El borrador ha cambiado mientras escribías. Tu texto sigue aquí. Si lo guardas, sustituye a esta versión:",
    discardEdits: "Descartar cambios",
    saveEdits: "Guardar cambios",
    waiting: "Esperando el resultado…",
    expired: "El borrador ha caducado. No se ha enviado nada.",
    cancel: "Cancelar",
    edit: "Editar",
    send: "Enviar",
    notOpen: "Este borrador no está abierto aquí ahora mismo.",
    outcomes: {
      sent: "Mensaje enviado.",
      cancelled: "Mensaje cancelado. No se ha enviado nada.",
      failed: "El mensaje no se ha enviado.",
      indeterminate:
        "No se sabe si se ha enviado. Mira la conversación antes de volver a enviarlo.",
    },
  },
  reminder: {
    name: "Recordatorio",
    created: "Creado",
    sameTitle: (count) =>
      count === 1
        ? "Hay otro recordatorio con este título."
        : `Hay otros ${count} recordatorios con este título.`,
  },
  createReminder: {
    title: "Crear recordatorio",
    when: "Cuándo",
    firesOnce: "Avisa una sola vez. Cuando ya ha avisado, no se puede deshacer.",
    outcomes: {
      created: "Recordatorio creado.",
      elapsed: "Esa hora pasó antes de que respondieras, así que no se ha creado.",
      denied: "No se ha creado ningún recordatorio.",
      failed: "No se ha podido crear el recordatorio.",
      indeterminate: "No se sabe el resultado. Mira tus recordatorios antes de volver a pedirlo.",
    },
  },
  moveReminder: {
    title: "Cambiar la hora del recordatorio",
    from: "Antes",
    to: "Ahora",
    firesOnce: "Avisa una sola vez, a la hora nueva y no a la anterior.",
    outcomes: {
      moved: "Recordatorio cambiado.",
      elapsed: "La hora nueva pasó antes de que respondieras, así que no se ha cambiado.",
      stale: "El recordatorio cambió o avisó antes de que respondieras, así que sigue como estaba.",
      absent: "Ese recordatorio ya no existe.",
      denied: "El recordatorio sigue a la misma hora.",
      failed: "No se ha podido cambiar el recordatorio.",
      indeterminate: "No se sabe el resultado. Mira el recordatorio antes de volver a intentarlo.",
    },
  },
  pauseReminder: {
    title: "Pausar recordatorio",
    next: "Próximo aviso",
    repeats: "Se repite",
    kinds: {
      recurring: "Se paran todos los avisos hasta que lo reanudes en «Paused reminders».",
      once: "Este recordatorio deja de avisar. Puedes reanudarlo en «Paused reminders» hasta que pase su hora. Después hay que crear uno nuevo.",
    },
    buttons: { deny: "Mantener", approve: "Pausar" },
    outcomes: {
      paused: "Recordatorio pausado.",
      stale: "El recordatorio cambió o ya avisó, así que no se ha pausado.",
      absent: "El recordatorio ya no existe.",
      denied: "El recordatorio sigue activo.",
      failed: "No se ha podido pausar el recordatorio.",
      indeterminate:
        "No se sabe si se ha pausado. Mira el recordatorio antes de volver a intentarlo.",
    },
  },
  place: (device) =>
    device?.name
      ? `en ${device.name}`
      : {
          desktop: "en tu ordenador",
          phone: "en tu teléfono",
          ipad: "en tu iPad",
          watch: "en tu reloj",
          other: "en otro dispositivo",
        }[device?.kind ?? "other"],
  decided: (at) => ({
    approved: `Aprobado${at}.`,
    declined: `Rechazado${at}.`,
    answered: `Respondido${at}.`,
    sending: `Aprobado${at}. Se está enviando.`,
    sent: `Aprobado${at} y enviado.`,
    cancelled: `Cancelado${at}. No se ha enviado nada.`,
    failed: `Aprobado${at}, pero no ha funcionado.`,
    uncertain: `Aprobado${at}. No se sabe si ha funcionado, así que compruébalo antes de volver a pedirlo.`,
    closed: "Esto ha terminado sin tu respuesta. No se ha hecho nada.",
  }),
};

const IT: CardTexts = {
  offline: "Offline. I messaggi partiranno alla riconnessione.",
  offlineImage: "L’immagine sarà disponibile alla riconnessione",
  buttons: { deny: "Rifiuta", approve: "Approva una volta" },
  sending: { deny: "Non inviare", approve: "Invia" },
  buying: { deny: "Non acquistare", approve: "Acquista" },
  expired: "L’approvazione è scaduta.",
  unconfirmed: "Non è stato possibile confermare la decisione.",
  pluginAction: "Conferma l’azione del plugin",
  destructiveAction: "Conferma l’azione distruttiva del plugin",
  plugin: "Plugin",
  server: "Server",
  action: "Azione",
  details: "Dettagli",
  sendEmail: "Invio questa email?",
  sendMessage: (service) => `Invio questo messaggio su ${service}?`,
  sendReaction: (service) => `Invio questa reazione su ${service}?`,
  emailMayArriveTwice:
    "Un tentativo precedente potrebbe essere andato a buon fine. Controlla prima nella Posta inviata, o potrebbe arrivare due volte.",
  chatMayArriveTwice:
    "Un tentativo precedente potrebbe essere andato a buon fine. Controlla prima nella chat, o potrebbe arrivare due volte.",
  hiddenInEmail: "Questa email contiene caratteri invisibili che qui non si possono mostrare.",
  hiddenInMessage:
    "Questo messaggio contiene caratteri invisibili che qui non si possono mostrare.",
  from: "Da",
  to: "A",
  cc: "Cc",
  bcc: "Ccn",
  repliesTo: "Le risposte vanno a",
  subject: "Oggetto",
  noSubject: "(nessun oggetto)",
  attached: "Allegati",
  emailText: "Testo dell’email",
  noText: "(nessun testo)",
  plainTextNote: "Le app di posta che mostrano solo testo semplice useranno questa versione:",
  plainText: "Versione in testo semplice",
  group: "Gruppo",
  replyTo: "Risponde a",
  reactsTo: "Reagisce a",
  disappears: "Scompare",
  after: (time) => `dopo ${time}`,
  reaction: "Reazione",
  messageText: "Testo del messaggio",
  previewOf: (name) => `Anteprima di ${name}`,
  noPicture: "Non è stato possibile mostrare l’immagine.",
  noVideo: "Non è stato possibile caricare il video.",
  unplayable: "Questo dispositivo non può riprodurre il video.",
  tryAgain: "Riprova",
  loading: "Caricamento…",
  playVideo: "Guarda il video",
  play: (name) => `Riproduci ${name}`,
  asked: (place) => `Chiesto ${place}`,
  away: "Al momento non c’è connessione. Potrai rispondere appena torna.",
  gone: "Questa richiesta non è più aperta.",
  close: "Chiudi",
  waitsElsewhere: "In attesa altrove",
  waitsThere: (place) => `Aspetta la tua risposta ${place}`,
  secretThere: (place) =>
    `Lì hai aperto qualcosa di riservato, e questa richiesta potrebbe ripeterlo. Per questo puoi leggerla e rispondere solo ${place}.`,
  closedThere: "Al momento lì Overseer non è aperto.",
  notArrived: "La tua risposta non è arrivata. Rispondi di nuovo.",
  uncertain:
    "Overseer non ha confermato la tua risposta. Puoi rispondere di nuovo. Vale solo la prima risposta.",
  notConnected: "Al momento non c’è connessione. Riprova tra poco.",
  notRecorded: "Non è stata registrata nessuna decisione. Chiedi una nuova approvazione.",
  unverified: {
    pause:
      "Non è stato possibile verificare la sospensione. Controlla il promemoria prima di riprovare.",
    create:
      "Non è stato possibile verificare se è stato creato. Controlla i promemoria prima di chiederlo di nuovo.",
    move: "Non è stato possibile verificare se è stato spostato. Controlla i promemoria prima di chiederlo di nuovo.",
    tool: "Non è stato possibile verificare la decisione. Controlla la regola di avviso prima di riprovare.",
  },
  onItsWay: "Una risposta è già in arrivo.",
  notSent: "Non è stato possibile inviare la risposta.",
  stop: (name) => `Ferma ${name}`,
  pause: (name) => `Metti in pausa ${name}`,
  noAudio: "Non è stato possibile caricare l’audio.",
  audioStopped: "Non è stato possibile riprodurlo. Tocca per riprovare.",
  approval: "Approvazione",
  approvalNeeded: "Serve la tua approvazione",
  question: "Domanda",
  asksYou: (name) => `${name} ha una domanda`,
  chooseAtLeast: (count) => `Scegline almeno ${count}.`,
  otherAnswer: "Un’altra risposta",
  yourAnswer: "La tua risposta",
  sendAnswer: "Invia la risposta",
  draft: {
    title: "Bozza del messaggio",
    review: "Controlla il messaggio",
    address: "Indirizzo",
    channel: "Canale",
    message: "Messaggio",
    invalid: {
      subject: () =>
        "Oggetto: scrivilo su una sola riga, al massimo 500 caratteri, senza tabulazioni, caratteri nascosti o spazi all’inizio e alla fine.",
      body: () =>
        "Messaggio: scrivi un testo visibile, al massimo 20.000 caratteri, senza caratteri nascosti.",
    },
    notUpdated: "Non è stato possibile aggiornare la bozza.",
    notRecorded: "Per questa bozza non è stato registrato niente. Ricontrollala prima di inviarla.",
    unverified:
      "Non è stato possibile verificare la bozza. Controlla la conversazione prima di inviarla di nuovo.",
    unsaved: "Quello che hai scritto qui non era incluso",
    discardText: "Elimina il testo",
    changedMeanwhile:
      "La bozza è cambiata mentre scrivevi. Il tuo testo è ancora qui. Se lo salvi, sostituisce questa versione:",
    discardEdits: "Annulla le modifiche",
    saveEdits: "Salva le modifiche",
    waiting: "In attesa dell’esito…",
    expired: "La bozza è scaduta. Non è stato inviato niente.",
    cancel: "Annulla",
    edit: "Modifica",
    send: "Invia",
    notOpen: "Al momento questa bozza non è aperta qui.",
    outcomes: {
      sent: "Messaggio inviato.",
      cancelled: "Messaggio annullato. Non è stato inviato niente.",
      failed: "Il messaggio non è stato inviato.",
      indeterminate:
        "Non si sa se è stato inviato. Controlla la conversazione prima di inviarlo di nuovo.",
    },
  },
  reminder: {
    name: "Promemoria",
    created: "Creato",
    sameTitle: (count) =>
      count === 1
        ? "C’è un altro promemoria con questo titolo."
        : `Ci sono altri ${count} promemoria con questo titolo.`,
  },
  createReminder: {
    title: "Crea promemoria",
    when: "Quando",
    firesOnce: "Avvisa una volta sola. Dopo l’avviso non si può più annullare.",
    outcomes: {
      created: "Promemoria creato.",
      elapsed: "L’orario è passato prima della tua risposta, quindi non è stato creato.",
      denied: "Nessun promemoria creato.",
      failed: "Non è stato possibile creare il promemoria.",
      indeterminate: "L’esito non è chiaro. Controlla i promemoria prima di chiederlo di nuovo.",
    },
  },
  moveReminder: {
    title: "Sposta promemoria",
    from: "Prima",
    to: "Adesso",
    firesOnce: "Avvisa una volta sola, al nuovo orario e non più a quello vecchio.",
    outcomes: {
      moved: "Promemoria spostato.",
      elapsed: "Il nuovo orario è passato prima della tua risposta, quindi non è stato spostato.",
      stale:
        "Il promemoria è cambiato o è scattato prima della tua risposta, quindi non è stato spostato.",
      absent: "Quel promemoria non esiste più.",
      denied: "Promemoria non spostato.",
      failed: "Non è stato possibile spostare il promemoria.",
      indeterminate: "L’esito non è chiaro. Controlla il promemoria prima di riprovare.",
    },
  },
  pauseReminder: {
    title: "Sospendi promemoria",
    next: "Prossimo avviso",
    repeats: "Si ripete",
    kinds: {
      recurring: "Si fermano tutti gli avvisi finché non lo riattivi in «Paused reminders».",
      once: "Questo promemoria non avvisa più. Puoi riattivarlo in «Paused reminders» finché il suo orario non è passato. Dopo bisogna crearne uno nuovo.",
    },
    buttons: { deny: "Mantieni", approve: "Sospendi" },
    outcomes: {
      paused: "Promemoria sospeso.",
      stale: "Il promemoria è cambiato o è già scattato, quindi non è stato sospeso.",
      absent: "Il promemoria non esiste più.",
      denied: "Il promemoria resta attivo.",
      failed: "Non è stato possibile sospendere il promemoria.",
      indeterminate: "Non si sa se è stato sospeso. Controlla il promemoria prima di riprovare.",
    },
  },
  place: (device) =>
    device?.name
      ? `su ${device.name}`
      : {
          desktop: "sul tuo computer",
          phone: "sul tuo telefono",
          ipad: "sul tuo iPad",
          watch: "sul tuo orologio",
          other: "su un altro dispositivo",
        }[device?.kind ?? "other"],
  decided: (at) => ({
    approved: `Approvato${at}.`,
    declined: `Rifiutato${at}.`,
    answered: `Risposto${at}.`,
    sending: `Approvato${at}. L’invio è in corso.`,
    sent: `Approvato${at} e inviato.`,
    cancelled: `Annullato${at}. Non è stato inviato niente.`,
    failed: `Approvato${at}, ma non ha funzionato.`,
    uncertain: `Approvato${at}. Non si sa se ha funzionato, quindi controlla prima di chiederlo di nuovo.`,
    closed: "Si è chiuso senza la tua risposta. Non è stato fatto niente.",
  }),
};

export const CARD_TEXTS = defineLocaleCatalog<CardTexts>({ en: EN, "es-ES": ES, "it-IT": IT });
export const cardTexts = (language?: VoiceLocale) => forLocale(CARD_TEXTS, language);

export const lasts = (count: number, unit: Unit, language: VoiceLocale = "en") =>
  new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "long" }).format(count);

/** English follows the settings of the device, as those of an American and a Briton differ. */
const dateLocale = (language: VoiceLocale | undefined) =>
  language === "en" ? undefined : language;

/**
 * Shows the exact slot in the reminder's own zone, with its UTC offset (so the two 02:30s of a
 * clock change differ) and any seconds a one-off reminder was set to.
 */
export function slotInZone(instant: string, timeZone: string, language?: VoiceLocale) {
  const date = new Date(instant);
  const withinMinute = date.getUTCSeconds() * 1000 + date.getUTCMilliseconds();
  try {
    return new Intl.DateTimeFormat(dateLocale(language), {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...(withinMinute ? { second: "2-digit" } : {}),
      ...(withinMinute % 1000 ? { fractionalSecondDigits: 3 } : {}),
      timeZone,
      timeZoneName: "shortOffset",
    }).format(date);
  } catch {
    return instant;
  }
}

export function dateInZone(instant: string, timeZone: string, language?: VoiceLocale) {
  try {
    return new Intl.DateTimeFormat(dateLocale(language), {
      dateStyle: "medium",
      timeZone,
    }).format(new Date(instant));
  } catch {
    return instant;
  }
}
