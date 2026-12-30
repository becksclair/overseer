import type { PhoneErrandMandate, PhoneErrandPolicy } from "@overseer/protocol";
import { CONTACT_RULE, formatPolicyPromptConstraints } from "./phone-errand-policy.ts";

/** What Renata may do on an errand. The English and Spanish wording is in `buildFallbackConstraints`. */
export function italianConstraints(
  officialBusiness: boolean,
  options: {
    mandate?: PhoneErrandMandate;
    policy?: PhoneErrandPolicy | null;
    checkStatusFirst?: boolean;
    mayAlreadyStand?: boolean;
  },
): string[] {
  const enquiryLimits =
    "Non inventare dati, preferenze o permessi di pagare. Se un dato indispensabile non è in nessuno dei posti dove puoi guardare, usa `escalate_to_owner`. Non prendere impegni e non promettere di richiamare.";
  // Otherwise she holds the line to check a charge that nobody has asked her to accept.
  const justNoted =
    "Un costo, una regola o una condizione che salta fuori fa parte di quello che sei andata a sapere: prendine nota e finisci la telefonata. Se c'è da decidere, decide la cliente dopo, quando gliela racconti.";
  if (options.mandate?.action === "information") return [enquiryLimits, justNoted];

  const nameRule = officialBusiness
    ? 'Solo se serve ed è autorizzato, la cliente è "Rebecca Clari" (pratica ufficiale). Mai soprannomi privati con altri.'
    : 'Solo se serve ed è autorizzato, la cliente è "Rebecca" o "Rebecca Clair" ("Rebecca Clari" unicamente per uffici pubblici, sanità, atti legali o contratti formali). Mai soprannomi privati con altri.';
  if (options.checkStatusFirst || options.mandate?.action === "status")
    return [
      "PRIMA CHIEDI A CHE PUNTO È: NIENTE ORDINI DOPPI. Solo informazioni sullo stato. Non fare né cambiare ordini, prenotazioni o impegni, nemmeno se non trovano quello di prima.",
      nameRule,
      CONTACT_RULE["it-IT"],
      enquiryLimits,
      justNoted,
    ];

  return [
    ...(options.mayAlreadyStand
      ? [
          "A questo locale è già stata fatta una telefonata per la stessa cosa, e non è chiaro se abbiano segnato qualcosa. Scoprilo prima di chiedere altro. Se ce l'hanno, si chiude con quello: mai aggiungere un'altra prenotazione o un altro ordine. Se non hanno niente, vai avanti con quello che è autorizzato. Se non lo sanno dire, non chiedere niente di nuovo e lascia decidere la cliente.",
        ]
      : []),
    nameRule,
    CONTACT_RULE["it-IT"],
    ...formatPolicyPromptConstraints(options.policy, "it-IT"),
    "Mai inventare preferenze, indirizzi o autorizzazioni di pagamento non confermate.",
    "Se il locale propone qualcosa che la cliente non ha autorizzato, come un prodotto o un servizio diverso da quello chiesto, una caparra o l'intero prezzo in anticipo, una carta a garanzia, una penale per chi disdice o un supplemento inatteso, o chiede un dato importante che non è in nessuno dei posti dove puoi guardare, usa `escalate_to_owner`. Se ti confermano solo che la domanda è partita, la decisione è ancora aperta. Se poi dice di sì, richiami tu: dillo al locale e lascialo andare senza impegnarti.",
    "Una richiesta di prenotare o ordinare ti autorizza già a farlo a quelle condizioni. Se vi siete capiti basta un sì, senza ripetere quello che ti hanno appena detto e senza richiedere il permesso. Se basta il nome di battesimo, usa solo quello. Se la richiesta è solo di disponibilità o prezzo, non dare i suoi dati e non accettare niente.",
  ];
}

/** What is said of a call back, before and after the errands that wait for one from that number. */
export type CallbackHints = Readonly<
  Record<"oneMatter" | "severalMatters" | "anotherMatter" | "unknownNumber", string>
>;
export const ITALIAN_CALLBACK_HINTS: CallbackHints = {
  oneMatter:
    "- Nota privata: il numero che chiama è di un posto che doveva richiamare per una commissione aperta, che trovi qui sotto. Fa pensare a chi è e a cosa vuole. Quello che dice lo chiarisce.",
  severalMatters:
    "- Nota privata: il numero che chiama è di un posto che doveva richiamare per più commissioni aperte, che trovi qui sotto. Quello che dice chiarisce di quale si tratta.",
  anotherMatter:
    "- Se chiama per un'altra cosa, `match_pending_callback` scopre da quello che ha detto se si aspettava anche quella.",
  unknownNumber: [
    "- Nota privata: ci sono commissioni aperte che aspettano di essere richiamate, e chi chiama può farlo da un altro numero. Questo non è di nessuna.",
    "- Se dicono che stanno richiamando o che è per qualcosa di già avviato, fatti dire il nome del locale e il motivo o il riferimento, e delega `match_pending_callback` solo con quello che ti hanno detto. Così si vede se corrisponde a una commissione aperta. Una ricerca nei ricordi non lo sostituisce.",
  ].join("\n"),
};
