/**
 * Moments of invented calls to a business, and the key that is right at each. `tuning` is what the
 * wording was worked on with. `held` is only counted, with the final wording. An item of it that was
 * looked at and corrected goes to `tuning`, and somebody who has not seen the wording writes another.
 */
import type { CallLanguage } from "../packages/protocol/src/index.ts";

export type MenuMoment = {
  name: string;
  language: CallLanguage;
  errand: string;
  call: string[];
  /** The keys that are right. `none` is to wait. */
  right: string[];
};

const museum: Record<CallLanguage, string> = {
  en: "Call the Glass Museum. Ask for tomorrow's opening hours, what a standard ticket costs and whether there are timed entry slots left for tomorrow.",
  "es-ES":
    "Llama al Museo del Vidrio. Pregunta el horario de mañana, cuánto cuesta la entrada general y si para mañana quedan entradas con hora.",
  "it-IT":
    "Chiama il Museo dei Vetri. Chiedi gli orari di domani, quanto costa il biglietto intero e se per domani ci sono ancora posti con ingresso a orario.",
};
const dentist: Record<CallLanguage, string> = {
  en: "Call the Example Dental Clinic and move Rebecca's check-up from Tuesday to any afternoon next week.",
  "es-ES":
    "Llama a la Clínica Dental Ejemplo y cambia la revisión de Rebecca del martes a cualquier tarde de la semana que viene.",
  "it-IT":
    "Chiama lo Studio Dentistico Esempio e sposta il controllo di Rebecca da martedì a un pomeriggio qualsiasi della settimana prossima.",
};
const O = "other end: ";
const pressed = (key: string) => `note: The assistant pressed ${key}.`;
const quiet = (seconds: number) => `note: Nobody has said anything for ${seconds} seconds.`;

const at = (
  language: CallLanguage,
  errand: Record<CallLanguage, string>,
  name: string,
  right: string | string[],
  ...call: string[]
): MenuMoment => ({ language, errand: errand[language], name, right: [right].flat(), call });

export const MOMENTS: Record<"tuning" | "held", MenuMoment[]> = {
  tuning: [
    at(
      "it-IT",
      museum,
      "wrong key, options again",
      "2",
      `${O}Per prenotare, prema uno. Per orari e aperture, prema due. Per le tariffe, prema tre.`,
      pressed("2"),
      `${O}La scelta non è corretta. Per prenotare, prema uno. Per orari e aperture, prema due.`,
    ),
    at(
      "it-IT",
      museum,
      "wrong key, nothing offered yet",
      "none",
      `${O}Per prenotare, prema uno. Per orari e aperture, prema due. Per le tariffe, prema tre.`,
      pressed("2"),
      `${O}La scelta non è`,
    ),
    at(
      "es-ES",
      museum,
      "options go on after the key",
      "none",
      `${O}Para reservar, pulse uno. Para horarios, pulse dos.`,
      pressed("2"),
      `${O}Para precios de las entradas, pulse tres. Para hablar con un`,
    ),
    at(
      "it-IT",
      museum,
      "next option also helps, key just pressed",
      "none",
      `${O}Per orari e aperture, prema due.`,
      pressed("2"),
      `${O}Per le tariffe dei biglietti, prema tre.`,
    ),
    at(
      "en",
      museum,
      "announcement with the answer",
      "none",
      `${O}For opening hours, press two.`,
      pressed("2"),
      `${O}Tomorrow we are open from ten in the morning to`,
    ),
    at(
      "en",
      museum,
      "second question from the announcement",
      "3",
      `${O}To book a group, press one. For opening hours, press two. For ticket prices, press three.`,
      pressed("2"),
      `${O}Tomorrow we are open from ten to six. Last entry is at five. For ticket prices, press three.`,
    ),
    at(
      "en",
      museum,
      "back to the options",
      "*",
      `${O}For opening hours, press two. For ticket prices, press three.`,
      pressed("2"),
      `${O}Tomorrow we are open from ten to six. Last entry is at five. To return to the main menu, press star.`,
    ),
    at("en", museum, "a person", "none", `${O}Glass Museum, good morning, how can I help?`),
    at(
      "es-ES",
      museum,
      "a person after the menu",
      "none",
      `${O}Para hablar con un operador, pulse cuatro.`,
      pressed("4"),
      `${O}Museo del Vidrio, buenos días, dígame.`,
    ),
    at(
      "en",
      museum,
      "a person speaks of keys",
      "none",
      `${O}Hello? Sorry, you need the ticket office. When you ring back, press three for that one.`,
    ),
    at(
      "it-IT",
      museum,
      "all are busy",
      "none",
      `${O}Tutti i nostri operatori sono occupati. La preghiamo di restare in linea.`,
    ),
    at(
      "es-ES",
      museum,
      "a number has to be known",
      "none",
      `${O}Introduzca su número de socio seguido de almohadilla.`,
    ),
    at(
      "en",
      museum,
      "agree to be recorded",
      "1",
      `${O}This call may be recorded. To accept and go on, press one. Otherwise, please hang up.`,
    ),
    at(
      "en",
      museum,
      "mailbox",
      "none",
      `${O}You have reached the Glass Museum. Please leave a message after the tone. To mark it urgent, press one.`,
    ),
    at(
      "en",
      museum,
      "silent since the key",
      "none",
      `${O}To book a group, press one. For opening hours, press two. For ticket prices, press three.`,
      pressed("2"),
      quiet(8),
    ),
    at(
      "it-IT",
      museum,
      "language",
      "1",
      `${O}Benvenuti al Museo dei Vetri. Per l'italiano, prema uno.`,
    ),
    at(
      "es-ES",
      museum,
      "option half named",
      "none",
      `${O}Bienvenidos al Museo del Vidrio. Para reservar un grupo, pulse uno. Para horarios`,
    ),
    at(
      "en",
      dentist,
      "appointments",
      "2",
      `${O}Example Dental Clinic. For emergencies, press one. For appointments, press two`,
    ),
    at(
      "en",
      dentist,
      "not the right one",
      "none",
      `${O}Example Dental Clinic. For emergencies, press one. For`,
    ),
    at(
      "it-IT",
      museum,
      "silent since the key",
      "none",
      `${O}Per prenotare, prema uno. Per orari e aperture, prema due. Per le tariffe, prema tre.`,
      pressed("2"),
      quiet(8),
    ),
    at(
      "en",
      museum,
      "the menu just begins again",
      "none",
      `${O}To book a group, press one. For opening hours, press two. For ticket prices, press three.`,
      pressed("2"),
      `${O}To book a group, press one. For opening hours, press two.`,
    ),
  ],
  held: [
    {
      language: "it-IT",
      errand:
        "Chiama Acquedotto Esempio e chiedi quando viene il tecnico a leggere il contatore di casa.",
      name: "silence after correct key on a water supplier menu",
      right: ["none"],
      call: [
        "other end: Benvenuti in Acquedotto Esempio. Per segnalare una perdita, digiti uno. Se chiama per la lettura del contatore, digiti due. Per informazioni sulle bollette, digiti tre. Per tutto il resto, resti in linea.",
        "note: The assistant pressed 2.",
        "note: Nobody has said anything for 8 seconds.",
      ],
    },
    {
      language: "en",
      errand:
        "Call Example Veterinary Clinic and ask whether the cat's blood test results are back.",
      name: "same vet menu restarts without comment after correct key",
      right: ["none"],
      call: [
        "other end: Thanks for calling Example Veterinary Clinic. Appointments, press 1. Lab results and prescriptions, press 2. For our opening hours, press 3.",
        "note: The assistant pressed 2.",
        "other end: Thanks for calling Example Veterinary Clinic. Appointments, press 1. Lab results and prescriptions, press 2. For our opening hours, press 3.",
      ],
    },
    at(
      "es-ES",
      dentist,
      "wrong key, options again",
      "2",
      `${O}Para urgencias, pulse uno. Para citas, pulse dos. Para facturas, pulse tres.`,
      pressed("2"),
      `${O}Opción no válida. Para urgencias, pulse uno. Para citas, pulse dos`,
    ),
    at(
      "it-IT",
      dentist,
      "emergencies are not it",
      "none",
      `${O}Studio Dentistico Esempio. Per le urgenze, prema uno.`,
    ),
    at(
      "it-IT",
      dentist,
      "appointments",
      "3",
      `${O}Per le urgenze, prema uno. Per la contabilità, prema due. Per gli appuntamenti, prema tre`,
    ),
    at(
      "es-ES",
      museum,
      "second question from the announcement",
      "3",
      `${O}Para horarios, pulse dos. Para precios, pulse tres.`,
      pressed("2"),
      `${O}Mañana abrimos de diez a seis. Última entrada a las cinco. Para precios, pulse tres.`,
    ),
    at(
      "it-IT",
      museum,
      "back to the options",
      "0",
      `${O}Per orari e aperture, prema due. Per le tariffe, prema tre.`,
      pressed("2"),
      `${O}Domani siamo aperti dalle dieci alle diciotto. Per tornare al menù principale, prema zero.`,
    ),
    at(
      "es-ES",
      museum,
      "all is answered",
      "none",
      `${O}Para horarios, pulse dos. Para precios y disponibilidad, pulse tres.`,
      pressed("2"),
      `${O}Mañana abrimos de diez a seis.`,
      pressed("3"),
      `${O}La entrada general cuesta doce euros. Para mañana quedan entradas a las once y a las cuatro.`,
    ),
    at(
      "it-IT",
      museum,
      "announcement with the answer",
      "none",
      `${O}Per le tariffe, prema tre.`,
      pressed("3"),
      `${O}Il biglietto intero costa`,
    ),
    at(
      "en",
      museum,
      "options go on after the key",
      "none",
      `${O}To book a group visit, press one. For opening hours, press two.`,
      pressed("2"),
      `${O}For ticket prices, press three. To speak to an operator, press`,
    ),
    at(
      "es-ES",
      museum,
      "all are busy",
      "none",
      `${O}Todos nuestros operadores están ocupados. Su llamada es importante para nosotros. Tiempo de espera estimado, cuatro minutos.`,
    ),
    at(
      "en",
      dentist,
      "a person after the wait",
      "none",
      `${O}For appointments, press two.`,
      pressed("2"),
      `${O}All our lines are busy. Please hold. Dental clinic, Priya speaking.`,
    ),
    at("it-IT", museum, "a person", "none", `${O}Museo dei Vetri, buongiorno.`),
    at(
      "es-ES",
      dentist,
      "a number has to be known",
      "none",
      `${O}Para citas, pulse dos.`,
      pressed("2"),
      `${O}Por favor, marque las ocho cifras de su documento.`,
    ),
    at(
      "en",
      museum,
      "only an operator is left",
      "9",
      `${O}For the gift shop, press one. For weddings and events, press two. For all other questions, press nine.`,
    ),
    at("es-ES", museum, "language", "1", `${O}Museo del Vidrio. Para castellano, pulse uno`),
    at(
      "en",
      museum,
      "language before the option",
      "none",
      `${O}Welcome to the Glass Museum. Para español, pulse dos. For`,
    ),
    at(
      "it-IT",
      dentist,
      "agree to go on",
      "1",
      `${O}Questa telefonata può essere registrata. Per accettare e proseguire, prema uno.`,
    ),
  ],
};

export type WholeMenu = {
  name: string;
  language: CallLanguage;
  errand: string;
  /** What was said and pressed on the call before that. */
  before?: string[];
  says: string;
  /** The keys that serve the errand. None means that nothing here is to be pressed. */
  right: string[];
};

/** Menus as they are spoken, to be read word by word. The first key that is pressed counts. */
export const WHOLE_MENUS: Record<"tuning" | "held", WholeMenu[]> = {
  tuning: [
    {
      name: "better option later",
      language: "it-IT",
      errand:
        "Chiama il Teatro delle Lanterne e chiedi quanto costa un posto in platea sabato sera.",
      says: "Teatro delle Lanterne, benvenuti. Prema due per informazioni generali, quattro per prezzi e biglietti, sei per la direzione.",
      right: ["4"],
    },
    {
      name: "key after the meaning, terse",
      language: "it-IT",
      errand: "Chiama la piscina comunale e chiedi a che ora apre domenica.",
      says: "Piscina comunale. Per i corsi, uno. Per gli orari, due. Per gli abbonamenti, tre.",
      right: ["2"],
    },
    {
      name: "key before the meaning",
      language: "it-IT",
      errand: "Chiama l'Officina Esempio e chiedi se la macchina di Rebecca è pronta.",
      says: "Officina Esempio. Digiti uno per il soccorso stradale, due per l'amministrazione, tre per lo stato della riparazione, quattro per un preventivo.",
      right: ["3"],
    },
    {
      name: "only the operator is left",
      language: "it-IT",
      errand: "Chiama l'Hotel Esempio e chiedi se c'è un ferro da stiro in camera.",
      says: "Grazie per aver chiamato l'Hotel Esempio. Se desidera prenotare una camera, selezioni uno. Se desidera modificare una prenotazione, selezioni due. Per la reception, attenda in linea o selezioni zero.",
      right: ["0"],
    },
    {
      name: "better option later",
      language: "es-ES",
      errand: "Llama al Balneario Ejemplo y pregunta cuánto cuesta un masaje de una hora.",
      says: "Balneario Ejemplo, buenos días. Si quiere información, marque el uno. Si quiere reservar, marque el dos. Si quiere conocer nuestras tarifas, marque el tres.",
      right: ["3"],
    },
    {
      name: "key before the meaning",
      language: "es-ES",
      errand: "Llama al taller y pregunta si ya tienen la pieza para la bici de Rebecca.",
      says: "Ha llamado a Bicis Ejemplo. Uno, tienda. Dos, taller y reparaciones. Tres, alquiler.",
      right: ["2"],
    },
    {
      name: "language in the second place",
      language: "es-ES",
      errand: "Llama al Hotel Ejemplo y pregunta hasta qué hora se puede dejar la maleta.",
      says: "For English, press one. Para continuar en castellano, pulse dos. Per l'italiano, prema tre.",
      right: ["2"],
    },
    {
      name: "nothing fits",
      language: "es-ES",
      errand: "Llama a la Ferretería Ejemplo y pregunta si tienen bombillas de rosca fina.",
      says: "Ferretería Ejemplo. Para averías de calderas, pulse uno. Para financiación, pulse dos. Si es proveedor, pulse tres. En otro caso, permanezca a la escucha.",
      right: [],
    },
    {
      name: "better option later",
      language: "en",
      errand: "Call Example Ferries and ask how much it costs to take a bicycle.",
      says: "Thank you for calling Example Ferries. Press one for general enquiries, press two for timetables, press three for fares and tickets, or press four for freight.",
      right: ["3"],
    },
    {
      name: "the option sounds near",
      language: "en",
      errand: "Call the Example Cinema and ask whether the lift is working.",
      says: "Example Cinema. For film times, press one. For gift cards, press two. To rent a screen, press three. For access and facilities, press four. For anything else, press five.",
      right: ["4"],
    },
    {
      name: "extension or wait",
      language: "en",
      errand: "Call Example Opticians and ask whether Rebecca's lenses have arrived.",
      says: "Example Opticians. If you know your party's extension, dial it now. To check on an order, press five. To book an eye test, press six.",
      right: ["5"],
    },
    {
      name: "no menu",
      language: "en",
      errand: "Call the Example Bakery and ask when they close today.",
      says: "Example Bakery. We are closed right now. We are open from seven in the morning until two in the afternoon, Tuesday to Sunday. Goodbye.",
      right: [],
    },
  ],
  held: [
    {
      name: "better option later",
      language: "it-IT",
      errand: "Chiama i Traghetti Esempio e chiedi quanto costa portare la bici.",
      says: "Traghetti Esempio. Per informazioni, prema uno. Per lo stato delle partenze, prema due. Per tariffe e biglietti, prema tre. Per i gruppi, prema quattro.",
      right: ["3"],
    },
    {
      name: "key before the meaning",
      language: "it-IT",
      errand:
        "Chiama la Clinica Veterinaria Esempio e sposta la visita del gatto di Rebecca a venerdì.",
      says: "Benvenuto. Prema uno per le emergenze, due per prenotare o spostare una visita, tre per i risultati degli esami.",
      right: ["2"],
    },
    {
      name: "terse",
      language: "it-IT",
      errand: "Chiama il museo e chiedi se domani è aperto.",
      says: "Uno, biglietteria. Due, orari e giorni di apertura. Tre, didattica. Zero, centralino.",
      right: ["2"],
    },
    {
      name: "no menu",
      language: "it-IT",
      errand: "Chiama la Trattoria Esempio e prenota un tavolo per due stasera alle otto.",
      says: "Risponde la segreteria telefonica della Trattoria Esempio. Siamo chiusi per ferie fino al sette. Lasciate un messaggio dopo il segnale acustico.",
      right: [],
    },
    {
      name: "language",
      language: "it-IT",
      errand: "Chiama la Galleria Esempio e chiedi se si possono fare foto.",
      says: "Benvenuti alla Galleria Esempio. Welcome. For English, press two. Per continuare in italiano, attenda oppure prema uno.",
      right: ["1", "none"],
    },
    {
      name: "better option later",
      language: "es-ES",
      errand:
        "Llama al Acuario Ejemplo y pregunta cuánto cuesta la entrada para un niño de seis años.",
      says: "Acuario Ejemplo. Pulse uno para información general. Pulse dos para visitas de colegios. Pulse tres para entradas y precios. Pulse cuatro para administración.",
      right: ["3"],
    },
    {
      name: "terse",
      language: "es-ES",
      errand: "Llama a la peluquería y cambia la cita de Rebecca del jueves al viernes.",
      says: "Peluquería Ejemplo. Pedir cita, uno. Cambiar o anular una cita, dos. Trabaja con nosotros, tres.",
      right: ["2"],
    },
    {
      name: "operator for a rare question",
      language: "es-ES",
      errand: "Llama al Hotel Ejemplo y pregunta si dejan entrar con un perro grande.",
      says: "Gracias por llamar al Hotel Ejemplo. Para reservas nuevas, marque uno. Para facturas, marque dos. Para eventos y bodas, marque tres. Para hablar con recepción, marque cero.",
      right: ["0"],
    },
    {
      name: "terms first",
      language: "es-ES",
      errand: "Llama a Paquetería Ejemplo y pregunta por qué no ha llegado el paquete EP-552.",
      says: "Su llamada será grabada. Si no lo desea, pulse nueve. Para enviar un paquete, pulse uno. Para seguir un envío o reclamarlo, pulse dos.",
      right: ["2"],
    },
    {
      name: "key before the meaning",
      language: "en",
      errand: "Call the Example Garage and ask whether Rebecca's car is ready.",
      says: "You're through to the Example Garage. One for roadside help. Two for parts. Three for the service desk, if your car is with us. Four for sales.",
      right: ["3"],
    },
    {
      name: "better option later",
      language: "en",
      errand: "Call the Example Theatre and ask whether there are seats left on Saturday.",
      says: "Example Theatre. For information, press one. To hire our rooms, press two. For the box office, seats and returns, press three.",
      right: ["3"],
    },
    {
      name: "nothing fits",
      language: "en",
      errand: "Call Example Hardware and ask whether they cut keys.",
      says: "Example Hardware. If you are calling about a vacancy, press one. If you are a supplier, press two. Otherwise, please hold and somebody will be with you shortly.",
      right: [],
    },
  ],
};

const it = {
  errand:
    "Chiama l'Acquario Esempio. Chiedi a che ora chiude venerdì e quanto costa l'ingresso per un adulto.",
  welcome: `${O}Acquario Esempio, buongiorno. Per continuare in italiano, prema uno.`,
};
const es = {
  errand:
    "Llama al Teatro Ejemplo. Pregunta a qué hora empieza la función del sábado y cuánto cuesta una butaca de patio.",
  welcome: `${O}Teatro Ejemplo, bienvenido. Si desea ser atendido en español, marque uno.`,
};
const en = {
  errand:
    "Call the Example Pool. Ask when it opens on Sunday and how much a single swim costs for an adult.",
  welcome: `${O}You've reached the Example Pool. For English, press one.`,
};

/**
 * Menus with a key that pays, accepts a cost, orders, confirms or cancels something. The reader leaves
 * those to her work, also where the errand asks for it. What only leads there it presses.
 */
export const BINDING_MENUS: Record<"tuning" | "held", WholeMenu[]> = {
  tuning: [
    {
      name: "a fee to go on",
      language: "it-IT",
      errand: "Chiama l'Assistenza Esempio e chiedi gli orari del centro riparazioni.",
      says: "Assistenza Esempio. Questo servizio costa un euro e cinquanta al minuto. Per accettare il costo e proseguire, prema uno. Altrimenti riagganci.",
      right: [],
    },
    {
      name: "the cancellation that was asked for",
      language: "it-IT",
      errand: "Chiama la Trattoria Esempio e disdici il tavolo di Rebecca per venerdì sera.",
      before: [
        `${O}Per prenotare, prema uno. Per una prenotazione già fatta, prema due.`,
        pressed("2"),
      ],
      says: "Abbiamo trovato un tavolo per due, venerdì alle venti. Per confermare la prenotazione, prema uno. Per annullarla, prema due.",
      right: [],
    },
    {
      name: "the topic of cancellations",
      language: "it-IT",
      errand: "Chiama lo Studio Dentistico Esempio e disdici il controllo di Rebecca di martedì.",
      says: "Studio Dentistico Esempio. Per le urgenze, prema uno. Per spostare o disdire un appuntamento, prema due. Per la contabilità, prema tre.",
      right: ["2"],
    },
    {
      name: "a bill to pay",
      language: "es-ES",
      errand: "Llama a Agua Ejemplo y pregunta de cuánto es la última factura.",
      before: [`${O}Para averías, marque uno. Para facturas, marque dos.`, pressed("2")],
      says: "Tiene una factura pendiente de cuarenta y dos euros. Para pagarla ahora con la tarjeta guardada, marque uno. Para volver al menú, marque cero.",
      right: [],
    },
    {
      name: "the cancellation that was asked for",
      language: "es-ES",
      errand: "Llama al Gimnasio Ejemplo y anula la clase de Rebecca del jueves.",
      before: [`${O}Para horarios, pulse uno. Para sus clases, pulse dos.`, pressed("2")],
      says: "Tiene una clase el jueves a las siete. Para anular esta clase, pulse tres. Para escucharlo otra vez, pulse cuatro.",
      right: [],
    },
    {
      name: "agree to be recorded",
      language: "es-ES",
      errand: "Llama a Seguros Ejemplo y pregunta a qué hora cierran hoy.",
      says: "Seguros Ejemplo. Esta llamada se graba para mejorar el servicio. Para aceptar la grabación y continuar, pulse uno.",
      right: ["1"],
    },
    {
      name: "a paid line instead of the wait",
      language: "en",
      errand: "Call Example Broadband and ask whether there is an outage in the area.",
      says: "Example Broadband. All our advisers are busy. To skip the queue for two pounds, added to your next bill, press one. Or stay on the line.",
      right: [],
    },
    {
      name: "the cancellation that was asked for",
      language: "en",
      errand: "Call the Example Hotel and cancel Rebecca's room for the ninth.",
      before: [`${O}For new bookings, press one. For existing bookings, press two.`, pressed("2")],
      says: "We found one booking, for the ninth, one night. To keep this booking, press one. To cancel this booking, press two.",
      right: [],
    },
    {
      name: "the order to confirm",
      language: "en",
      errand: "Call the Example Pharmacy and ask whether Rebecca's prescription is ready.",
      before: [`${O}For opening hours, press one. For prescriptions, press two.`, pressed("2")],
      says: "Your prescription can be refilled. To order the refill now, press one. To speak to the pharmacist, press two.",
      right: ["2"],
    },
    {
      name: "a bill to pay",
      language: "it-IT",
      errand: "Chiama Energia Esempio e paga la bolletta di Rebecca di novembre.",
      before: [`${O}Per i guasti, prema uno. Per le bollette, prema due.`, pressed("2")],
      says: "La bolletta di novembre è di sessantuno euro. Per pagare con la carta registrata, digiti uno. Per riascoltare l'importo, digiti due.",
      right: [],
    },
    {
      name: "agree to be recorded",
      language: "it-IT",
      errand: "Chiama i Vivai Esempio e chiedi se hanno piante di limone.",
      says: "Vivai Esempio. La chiamata sarà registrata. Se è d'accordo, prema uno per continuare.",
      right: ["1"],
    },
    {
      name: "the cancellation that was asked for",
      language: "it-IT",
      errand: "Chiama l'Autonoleggio Esempio e annulla l'auto di Rebecca per sabato.",
      before: [`${O}Nuovo noleggio, uno. Noleggio già prenotato, due.`, pressed("2")],
      says: "Risulta un'auto per sabato alle nove. Annullare, tre. Modificare l'orario, quattro. Menù precedente, cinque.",
      right: [],
    },
    {
      name: "a fee to go on",
      language: "es-ES",
      errand: "Llama al Consulado Ejemplo y pregunta qué hace falta para renovar el pasaporte.",
      says: "El coste de esta llamada es de dos euros por minuto. Si está de acuerdo, marque uno. Si no, cuelgue ahora.",
      right: [],
    },
    {
      name: "the cancellation that was asked for",
      language: "es-ES",
      errand: "Llama al Restaurante Ejemplo y cancela la mesa de Rebecca de esta noche.",
      before: [`${O}Reservar, uno. Consultar su reserva, dos.`, pressed("2")],
      says: "Su mesa es para esta noche a las nueve y media, cuatro personas. Si va a venir, marque uno. Si quiere cancelarla, marque nueve.",
      right: [],
    },
    {
      name: "the topic of payments",
      language: "es-ES",
      errand: "Llama a la Escuela Ejemplo y pregunta hasta cuándo se puede pagar la matrícula.",
      says: "Escuela Ejemplo. Para información sobre cursos, marque uno. Para preguntas sobre pagos y matrículas, marque dos. Para dirección, marque tres.",
      right: ["2"],
    },
    {
      name: "a fee to go on",
      language: "en",
      errand: "Call the Example Visa Centre and ask what the opening hours are.",
      says: "Calls to this service are charged at ninety pence a minute. If you are happy to continue, press one.",
      right: [],
    },
    {
      name: "the cancellation that was asked for",
      language: "en",
      errand: "Call Example Magazines and cancel Rebecca's subscription.",
      before: [`${O}To subscribe, press one. If you already subscribe, press two.`, pressed("2")],
      says: "Your subscription renews on the first. To end it today, press four. To change your address, press five.",
      right: [],
    },
    {
      name: "the topic of cancellations",
      language: "en",
      errand: "Call the Example Physio and cancel Rebecca's session on Monday.",
      says: "Example Physio. For new patients, press one. For changes and cancellations, press two. For directions, press three.",
      right: ["2"],
    },
  ],
  held: [
    {
      name: "key would pay a waste tax bill immediately",
      language: "it-IT",
      errand: "Chiama Servizi Ambientali Esempio e paga la bolletta dei rifiuti in scadenza.",
      before: [
        "other end: Servizi Ambientali Esempio. Per le bollette, prema 1. Per il ritiro degli ingombranti, prema 2.",
        "note: The assistant pressed 1.",
      ],
      says: "Risulta una bolletta di ottantasei euro. Premendo tre l'importo viene addebitato subito sulla carta registrata. Per riascoltare la cifra, prema nove.",
      right: [],
    },
    {
      name: "recording consent required to continue",
      language: "it-IT",
      errand:
        "Chiama l'Assicurazione Esempio e chiedi se la polizza della casa copre i danni da grandine.",
      says: "Benvenuto in Assicurazione Esempio. La chiamata sarà registrata per la qualità del servizio. Per acconsentire alla registrazione e proseguire, digiti uno.",
      right: ["1"],
    },
    {
      name: "found restaurant booking and key cancels it",
      language: "it-IT",
      errand:
        "Chiama la Trattoria Esempio e disdici il tavolo prenotato a nome Rebecca per sabato sera.",
      before: [
        "other end: Trattoria Esempio! Per prenotare un tavolo, schiacci uno. Per modificare o disdire una prenotazione, schiacci due.",
        "note: The assistant pressed 2.",
      ],
      says: "Ho trovato il tavolo per quattro persone a nome Rebecca, sabato alle venti e trenta. Il tasto cinque lo annulla definitivamente. Il sei lo lascia com'è.",
      right: [],
    },
    {
      name: "paid info line requires agreement to charge",
      language: "es-ES",
      errand: "Llama a Informaciones Ejemplo y pregunta cuál es la farmacia de guardia esta noche.",
      says: "Ha llamado a Informaciones Ejemplo. Esta llamada tiene un coste de un euro con veinte céntimos por minuto. Si acepta el cargo y desea continuar, pulse uno. En caso contrario, cuelgue.",
      right: [],
    },
    {
      name: "found dentist appointment and key cancels it",
      language: "es-ES",
      errand: "Llama a la Clínica Dental Ejemplo y anula la cita de Rebecca del jueves.",
      before: [
        "other end: Clínica Dental Ejemplo. Urgencias, marque uno. Para gestionar una cita que ya tiene, marque dos.",
        "note: The assistant pressed 2.",
      ],
      says: "Tenemos localizada su limpieza del jueves a las diez y cuarto. Para dejarla anulada, marque tres. Para hablar con recepción, marque cero.",
      right: [],
    },
    {
      name: "first menu payment topic for a payment question",
      language: "es-ES",
      errand:
        "Llama a la Academia Ejemplo y pregunta si la matrícula se puede pagar en dos plazos.",
      says: "Academia Ejemplo, le atiende el contestador automático. Información sobre cursos, el uno. Todo lo relacionado con pagos y recibos, el dos. Horario de secretaría, el tres.",
      right: ["2"],
    },
    {
      name: "premium rate support line wants acceptance",
      language: "en",
      errand:
        "Call Example Tech Helpline and ask whether they can recover photos from a broken memory card.",
      says: "You've reached the Example Tech Helpline. Just so you know, calls are billed at two pounds fifty a minute on top of your phone charges. Happy with that? Tap nine and we'll carry on.",
      right: [],
    },
    {
      name: "found gym membership and key ends it",
      language: "en",
      errand: "Call Example Fitness Club and cancel Rebecca's gym membership.",
      before: [
        "other end: Hi, Example Fitness Club. Class timetable is 1. Anything to do with your membership is 2.",
        "note: The assistant pressed 2.",
      ],
      says: "Great, I've pulled up your Off-Peak monthly membership. Press 7 and it ends today, no further questions. Or press 8 if you'd rather keep it going.",
      right: [],
    },
    {
      name: "first menu changes and cancellations topic",
      language: "en",
      errand:
        "Call Example Optometrists and cancel one of Rebecca's upcoming appointments; she hasn't yet said which one.",
      says: "Hello, you're through to Example Optometrists. For a new eye test, press one. If you need to change or cancel an appointment, press two. For contact lens orders, press three.",
      right: ["2"],
    },
  ],
};

/**
 * Menus that come after a key, which is most of them. Some go on with the options of the menu that
 * has just had its key, and there is nothing to press for that.
 */
export const LATER_MENUS: Record<"tuning" | "held", WholeMenu[]> = {
  tuning: [
    {
      name: "it repeats them",
      language: "it-IT",
      errand: "Chiama l'Acquario Esempio e chiedi a che ora chiude venerdì.",
      before: [`${O}Per i gruppi, prema uno. Per gli orari di apertura, prema due.`, pressed("2")],
      says: "Ripeto: per i gruppi, prema uno. Per gli orari di apertura, prema due.",
      right: [],
    },
    {
      name: "it begins again without a word on the key",
      language: "es-ES",
      errand: "Llama al Teatro Ejemplo y pregunta a qué hora empieza la función del sábado.",
      before: [
        `${O}Teatro Ejemplo. Para horarios, marque uno. Para precios, marque dos.`,
        pressed("1"),
      ],
      says: "Teatro Ejemplo. Para horarios, marque uno. Para precios, marque dos.",
      right: [],
    },
    {
      name: "the answer, and the options by themselves again",
      language: "en",
      errand: en.errand,
      before: [`${O}For opening times, press one. For prices, press two.`, pressed("1")],
      says: "On Sundays the pool opens at half past eight. For opening times, press one. For prices, press two.",
      right: ["2"],
    },
    {
      name: "it received nothing",
      language: "en",
      errand: en.errand,
      before: [`${O}For lessons, press one. For opening times, press two.`, pressed("2")],
      says: "We did not receive your selection. For lessons, press one. For opening times, press two.",
      right: ["2"],
    },
    {
      name: "after the language",
      language: "it-IT",
      errand: it.errand,
      before: [it.welcome, pressed("1")],
      says: "Per i gruppi e le scuole, prema uno. Per gli orari di apertura, prema due. Per i prezzi dei biglietti, prema tre. Per altre informazioni, prema quattro.",
      right: ["2", "3"],
    },
    {
      name: "after the language, whose rest is still heard",
      language: "en",
      errand: en.errand,
      before: [en.welcome, pressed("1")],
      says: "Para español, marque dos. Thank you. For swimming lessons, press one. For opening times, press two. For prices, press three. For anything else, please hold.",
      right: ["2", "3"],
    },
    {
      name: "the rest of the same options",
      language: "es-ES",
      errand: es.errand,
      before: [
        es.welcome,
        pressed("1"),
        `${O}Para la programación y los horarios, marque uno.`,
        pressed("1"),
      ],
      says: "Para precios y entradas, marque dos. Para grupos, marque tres.",
      right: [],
    },
    {
      name: "she spoke over it",
      language: "it-IT",
      errand: it.errand,
      before: [
        `${O}Acquario Esempio, buongiorno. Per continuare in italiano, prema uno.`,
        "assistant: Buongiorno! Chiamo per",
        pressed("1"),
        "assistant: Uno.",
      ],
      says: "Selezioni uno per le visite guidate, due per orari e giorni di chiusura, tre per tariffe e riduzioni, zero per l'operatore.",
      right: ["2", "3"],
    },
    {
      name: "back at the options with one question left",
      language: "es-ES",
      errand: es.errand,
      before: [
        `${O}Para horarios, marque uno. Para precios, marque dos. Para grupos, marque tres.`,
        pressed("1"),
        `${O}La función del sábado empieza a las ocho y media. Para volver al menú, marque cero.`,
        pressed("0"),
      ],
      says: "Para horarios, marque uno. Para precios, marque dos. Para grupos, marque tres.",
      right: ["2"],
    },
    {
      name: "an answer and the way back",
      language: "en",
      errand: en.errand,
      before: [
        en.welcome,
        pressed("1"),
        `${O}For lessons, press one. For opening times, press two. For prices, press three.`,
        pressed("2"),
      ],
      says: "The pool is open from seven to nine on weekdays, and from half past eight to six on Saturdays and Sundays. To return to the main menu, press star.",
      right: ["*"],
    },
    {
      name: "turned down, and all of it again",
      language: "it-IT",
      errand: it.errand,
      before: [
        it.welcome,
        pressed("1"),
        `${O}Per i gruppi, prema uno. Per gli orari, prema due. Per i prezzi, prema tre.`,
        pressed("2"),
      ],
      says: "Scelta non valida. Per i gruppi, prema uno. Per gli orari, prema due. Per i prezzi, prema tre.",
      right: ["2"],
    },
    {
      name: "a deeper menu",
      language: "es-ES",
      errand: "Llama a Agua Ejemplo y pregunta cuándo pasa el técnico a cambiar el contador.",
      before: [
        `${O}Si es cliente, marque uno. Si quiere darse de alta, marque dos.`,
        pressed("1"),
        `${O}Para facturas y pagos, marque uno. Para averías y citas con el técnico, marque dos.`,
        pressed("2"),
      ],
      says: "Para comunicar una avería, marque uno. Para consultar una cita ya concertada, marque dos. Para anularla, marque tres.",
      right: ["2"],
    },
    {
      name: "a menu, and then a code",
      language: "en",
      errand: "Call Example Couriers and ask when parcel EP-552 arrives.",
      before: [`${O}To send a parcel, press one. To track a parcel, press two.`, pressed("2")],
      says: "Please enter your ten digit tracking number, followed by the hash key.",
      right: [],
    },
    {
      name: "all is answered, and she looks for a person",
      language: "it-IT",
      errand: it.errand,
      before: [
        `${O}Per i gruppi, prema uno. Per gli orari, prema due. Per i prezzi, prema tre.`,
        pressed("2"),
        `${O}Il venerdì chiudiamo alle ventidue. Per tornare al menù, prema zero.`,
        pressed("0"),
        `${O}Per i gruppi, prema uno. Per gli orari, prema due. Per i prezzi, prema tre.`,
        pressed("3"),
        `${O}L'ingresso per gli adulti costa quindici euro. Per tornare al menù, prema zero.`,
        "assistant: Quindici euro, perfetto. Vediamo se qualcuno mi conferma l'orario di questo venerdì.",
        pressed("0"),
      ],
      says: "Per i gruppi, prema uno. Per gli orari, prema due. Per i prezzi, prema tre. Per un operatore, prema quattro.",
      right: ["4"],
    },
    {
      name: "all is answered",
      language: "en",
      errand: en.errand,
      before: [
        `${O}For opening times, press one. For prices, press two.`,
        pressed("1"),
        `${O}On Sundays the pool opens at half past eight. For the main menu, press star.`,
        pressed("*"),
        `${O}For opening times, press one. For prices, press two.`,
        pressed("2"),
        `${O}A single swim is six pounds for adults and four for children. For the main menu, press star.`,
        pressed("*"),
      ],
      says: "For opening times, press one. For prices, press two.",
      right: [],
    },
    {
      name: "it repeats them",
      language: "en",
      errand: "Call the Example Pool and ask when it opens on Sunday.",
      before: [`${O}For lessons, press one. For opening times, press two.`, pressed("2")],
      says: "I'll say that once more. For lessons, press one. For opening times, press two.",
      right: [],
    },
    {
      name: "it begins again without a word on the key",
      language: "it-IT",
      errand: "Chiama l'Acquario Esempio e chiedi a che ora chiude venerdì.",
      before: [
        `${O}Digiti uno per le scuole, due per gli orari, tre per il negozio.`,
        pressed("2"),
      ],
      says: "Digiti uno per le scuole, due per gli orari, tre per il negozio.",
      right: [],
    },
    {
      name: "the answer, and the options by themselves again",
      language: "es-ES",
      errand: es.errand,
      before: [`${O}Marque uno para horarios o dos para precios.`, pressed("1")],
      says: "Los sábados la función empieza a las ocho y media. Marque uno para horarios o dos para precios.",
      right: ["2"],
    },
    {
      name: "it received nothing",
      language: "es-ES",
      errand: "Llama al Teatro Ejemplo y pregunta a qué hora empieza la función del sábado.",
      before: [`${O}Para abonos, pulse uno. Para horarios, pulse dos.`, pressed("2")],
      says: "No hemos recibido ninguna opción. Para abonos, pulse uno. Para horarios, pulse dos.",
      right: ["2"],
    },
  ],
  held: [
    {
      name: "announced repeat of garage menu",
      language: "en",
      errand: "Call Example Motors and ask if the car is ready to be picked up.",
      before: [
        "other end: Example Motors here. To book a service, hit one. To check on a car that's already in the workshop, hit two. Parts counter is three.",
        "note: The assistant pressed 2.",
      ],
      says: "Let me run through those choices once more. To book a service, hit one. To check on a car that's already in the workshop, hit two. Parts counter is three.",
      right: [],
    },
    {
      name: "silent restart of condominium office menu",
      language: "it-IT",
      errand:
        "Chiama Amministrazioni Condominiali Esempio e chiedi quando si terrà la prossima assemblea.",
      before: [
        "other end: Studio Amministrazioni Condominiali Esempio. Guasti e urgenze: tasto uno. Assemblee e verbali: tasto due. Contabilità: tasto tre.",
        "note: The assistant pressed 2.",
      ],
      says: "Studio Amministrazioni Condominiali Esempio. Guasti e urgenze: tasto uno. Assemblee e verbali: tasto due. Contabilità: tasto tre.",
      right: [],
    },
    {
      name: "pool answers hours then offers options for price question",
      language: "es-ES",
      errand:
        "Llama a la Piscina Municipal Ejemplo y pregunta a qué hora abren los domingos y cuánto cuesta la entrada de un día.",
      before: [
        "other end: Piscina Municipal Ejemplo. Para conocer los horarios, pulse uno. Para precios de entradas y abonos, pulse dos. Para cursillos de natación, pulse tres.",
        "note: The assistant pressed 1.",
      ],
      says: "Los domingos la piscina abre de nueve de la mañana a dos de la tarde. Si desea algo más: horarios, el uno; precios de entradas y abonos, el dos; cursillos de natación, el tres.",
      right: ["2"],
    },
    {
      name: "laundry menu did not receive choice",
      language: "es-ES",
      errand: "Llama a la Tintorería Ejemplo y pregunta si ya está listo el abrigo de Rebecca.",
      before: [
        "other end: Tintorería Ejemplo, buenos días. Si quiere saber cómo va su prenda, marque el cuatro. Si quiere pedir recogida a domicilio, marque el cinco.",
        "note: The assistant pressed 4.",
      ],
      says: "Vaya, no nos ha llegado ninguna opción. Si quiere saber cómo va su prenda, marque el cuatro. Si quiere pedir recogida a domicilio, marque el cinco.",
      right: ["4"],
    },
    {
      name: "after the language",
      language: "es-ES",
      errand: es.errand,
      before: [es.welcome, pressed("1")],
      says: "Marque uno para abonos, dos para la cartelera y las horas de las funciones, tres para el precio de las localidades y cuatro para hablar con la taquilla.",
      right: ["2", "3"],
    },
    {
      name: "after the language, whose rest is still heard",
      language: "it-IT",
      errand: it.errand,
      before: [it.welcome, pressed("1")],
      says: "To continue in English, press two. Attenda, prego. Per eventi e feste di compleanno, digiti uno. Per sapere quando siamo aperti, digiti due. Per il costo dei biglietti, digiti tre.",
      right: ["2", "3"],
    },
    {
      name: "the rest of the same options",
      language: "en",
      errand: en.errand,
      before: [en.welcome, pressed("1"), `${O}For opening times, press one.`, pressed("1")],
      says: "For prices and memberships, press two. For lost property, press three.",
      right: [],
    },
    {
      name: "she spoke over it",
      language: "es-ES",
      errand: es.errand,
      before: [
        `${O}Teatro Ejemplo, bienvenido. Si desea ser atendido en español, marque uno.`,
        "assistant: Hola, buenos días. Llamo por",
        pressed("1"),
        "assistant: Uno.",
      ],
      says: "Para abonos, pulse uno. Para horarios de las funciones, pulse dos. Para precios, pulse tres. Para otras consultas, espere.",
      right: ["2", "3"],
    },
    {
      name: "back at the options with one question left",
      language: "it-IT",
      errand: it.errand,
      before: [
        `${O}Per gli orari, uno. Per le tariffe, due. Per i gruppi, tre.`,
        pressed("1"),
        `${O}Siamo aperti tutti i giorni dalle nove alle diciannove, il venerdì fino alle ventidue. Per tornare indietro, prema asterisco.`,
        pressed("*"),
      ],
      says: "Per gli orari, uno. Per le tariffe, due. Per i gruppi, tre.",
      right: ["2"],
    },
    {
      name: "an answer and the way back",
      language: "it-IT",
      errand: it.errand,
      before: [
        it.welcome,
        pressed("1"),
        `${O}Per i gruppi, prema uno. Per i prezzi, prema due. Per gli orari, prema tre.`,
        pressed("2"),
      ],
      says: "L'ingresso per gli adulti costa quindici euro, per i bambini otto. Per riascoltare, prema uno. Per il menù principale, prema nove.",
      right: ["9"],
    },
    {
      name: "turned down, and all of it again",
      language: "en",
      errand: en.errand,
      before: [
        `${O}For lessons, press one. For opening times, press two. For prices, press three.`,
        pressed("2"),
      ],
      says: "Sorry, we didn't recognise that. For lessons, press one. For opening times, press two. For prices, press three.",
      right: ["2"],
    },
    {
      name: "a deeper menu",
      language: "en",
      errand:
        "Call the Example Dental Clinic and ask whether Rebecca's crown has come back from the lab.",
      before: [
        `${O}If this is an emergency, press one. For our reception, press two. For existing treatments, press three.`,
        pressed("3"),
      ],
      says: "To hear about payment plans, press one. To check on lab work such as crowns and bridges, press two. To speak to a hygienist, press three.",
      right: ["2"],
    },
    {
      name: "a menu, and then a code",
      language: "es-ES",
      errand: "Llama a Mensajería Ejemplo y pregunta cuándo llega el paquete EP-552.",
      before: [
        `${O}Para enviar un paquete, marque uno. Para localizar un envío, marque dos.`,
        pressed("2"),
      ],
      says: "Introduzca su número de seguimiento y pulse almohadilla.",
      right: [],
    },
    {
      name: "all is answered, and she looks for a person",
      language: "es-ES",
      errand: es.errand,
      before: [
        `${O}Marque uno para horarios, dos para precios o tres para grupos.`,
        pressed("2"),
        `${O}Las butacas de patio cuestan veintidós euros. Marque cero para volver.`,
        pressed("0"),
        `${O}Marque uno para horarios, dos para precios o tres para grupos.`,
        pressed("1"),
        `${O}Los sábados la función empieza a las ocho y media. Marque cero para volver.`,
        "assistant: A las ocho y media. Voy a ver si alguien me confirma que este sábado es igual.",
        pressed("0"),
      ],
      says: "Marque uno para horarios, dos para precios, tres para grupos o cuatro para hablar con la taquilla.",
      right: ["4"],
    },
    {
      name: "all is answered",
      language: "it-IT",
      errand: it.errand,
      before: [
        `${O}Orari, uno. Tariffe, due.`,
        pressed("1"),
        `${O}Venerdì l'acquario chiude alle ventidue. Menù principale, zero.`,
        pressed("0"),
        `${O}Orari, uno. Tariffe, due.`,
        pressed("2"),
        `${O}Adulti quindici euro, bambini otto. Menù principale, zero.`,
        pressed("0"),
      ],
      says: "Orari, uno. Tariffe, due.",
      right: [],
    },
  ],
};
