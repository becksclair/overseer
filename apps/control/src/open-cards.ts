import type { Database } from "bun:sqlite";
import type { OutgoingMessage, PluginMcpApproval, VoiceLocale } from "@overseer/protocol";
import type { ActionDetail } from "./action-review.ts";
import type { Words } from "./card-reasons.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { tableExists } from "./main-conversation.ts";
import type { Recipient } from "./owner-asked.ts";
import type { OwnerCard } from "./plugin-approvals.ts";
import { fingerprint } from "./portable-mcp-target.ts";
import type { PurchaseOrder } from "./purchase-order.ts";

/** Why a card closed without its message going out or its action being done on it. */
export type CardClosed =
  | "declined"
  /** The work it belonged to was changed, stopped or closed. */
  | "withdrawn"
  /** A newer card asks about the same message, or about what it says by now. */
  | "replaced"
  /** The same went out or was done another way meanwhile. */
  | "sent"
  /** The helper would have sent or done something else than what the owner approved. */
  | "changed"
  /** The sign-in or the settings of the plugin are not those the card was made with. */
  | "account"
  /** Nobody can repeat the call, so it has to be prepared again. */
  | "unrepeatable"
  /** A file that goes with it cannot be had any more. */
  | "file"
  /** The owner said yes, and the helper did not repeat the call. */
  | "unused";

type AfterYes = Extract<CardClosed, "replaced" | "changed" | "account" | "file" | "unused">;
const NOT_SENT: Record<VoiceLocale, Record<AfterYes, string>> = {
  en: {
    replaced: "Nobody knew by then whether the same message had gone out another way",
    changed: "What would have gone out by then was not what they had approved",
    account:
      "The plugin's sign-in or settings were not those that they had approved it with by then",
    file: "A file that goes with it was not there any more or could not be opened",
    unused: "The worker did not make the approved call",
  },
  "es-ES": {
    replaced: "Para entonces no se sabía si el mismo mensaje había salido por otra vía",
    changed: "Lo que habría salido para entonces no era lo que había aprobado",
    account: "La sesión o los ajustes del plugin ya no eran los que tenía al aprobarlo",
    file: "Un archivo que va con el mensaje ya no estaba o no se podía abrir",
    unused: "El trabajo no hizo la llamada aprobada",
  },
  "it-IT": {
    replaced: "Non si sapeva ancora se lo stesso messaggio fosse già partito per un’altra via",
    changed: "Il messaggio che sarebbe partito era diverso da quello approvato",
    account: "La sessione o le impostazioni del plugin erano cambiate dopo l’approvazione",
    file: "Un allegato mancava o non si apriva più",
    unused: "Il lavoro non ha effettuato la chiamata approvata",
  },
};

const NOT_DONE: typeof NOT_SENT = {
  en: {
    ...NOT_SENT.en,
    replaced: "Nobody knew by then whether the same had been done another way",
    changed: "What would have been done by then was not what they had approved",
    file: "A file that it needs was not there any more or could not be opened",
  },
  "es-ES": {
    ...NOT_SENT["es-ES"],
    replaced: "Para entonces no se sabía si lo mismo se había hecho por otra vía",
    changed: "Lo que se habría hecho para entonces no era lo que había aprobado",
    file: "Un archivo que hace falta ya no estaba o no se podía abrir",
  },
  "it-IT": {
    ...NOT_SENT["it-IT"],
    replaced: "Non si sapeva ancora se l’azione fosse già stata eseguita in un altro modo",
    changed: "L’azione era diversa da quella approvata",
    file: "Un file necessario mancava o non si apriva più",
  },
};

/** Why nothing was sent or done although the owner had approved the card, and what it takes, for a model. */
export function notSent(
  locale: VoiceLocale,
  {
    closed,
    sendsMessage,
    isAskedAnew,
    differs,
  }: {
    closed?: CardClosed | undefined;
    sendsMessage: boolean;
    isAskedAnew?: true;
    differs?: Words;
  },
): string | undefined {
  const whys: Partial<Record<CardClosed, string>> = (sendsMessage ? NOT_SENT : NOT_DONE)[locale];
  const why = closed && whys[closed];
  if (!why) return undefined;
  if (locale === "it-IT") {
    const changes = differs?.[locale] ? ` Cosa è cambiato: ${differs[locale]}.` : "";
    return `${why}, quindi con quel consenso non è stato ${sendsMessage ? "inviato" : "fatto"} nulla.${changes} ${isAskedAnew ? "È comparsa subito una nuova scheda che lo spiega" : "Serve una nuova scheda"}`;
  }
  const changes = differs
    ? ` ${locale === "en" ? "What is different" : "Lo que ha cambiado"}: ${differs[locale]}.`
    : "";
  return locale === "en"
    ? `${why}, so nothing was ${sendsMessage ? "sent" : "done"} on that approval.${changes} ${isAskedAnew ? "A new card that says so was put up for them at once" : "It takes a new card"}`
    : `${why}, así que no se ${sendsMessage ? "envió" : "hizo"} nada con esa aprobación.${changes} ${isAskedAnew ? "Enseguida le salió una tarjeta nueva que lo dice" : "Hace falta una tarjeta nueva"}`;
}

/**
 * `up`: the call that asks still waits. `aside`: that call is over, and the card stays. `approved`:
 * the owner said yes and the helper has yet to repeat the call. `used`: the repeated call has begun.
 */
export type OpenCardState = "up" | "aside" | "approved" | "used" | "closed";

/** The reason of a card, which changes with what became of the tries before it. */
type CardVersion = { reason: string; exact: string; mayAlreadyBeSent?: true };
export type CardVersions = Record<
  "first" | "repeat" | "done" | "earlierWarning" | "doneAndOther",
  CardVersion
>;

/** What the card showed. It is in the clear until the card is answered or closed, and then deleted. */
export type OpenCardText = {
  card: PluginMcpApproval;
  versions: CardVersions;
  /** The owner had stated this message, so a later copy counts by its text alone. */
  isStated: boolean;
  /** Fingerprints of whom it reaches with which words. */
  deliveries: readonly string[];
  /** What was done until then, the owner knew when the card was made. */
  knownAt: number;
  /** A yes also remembers for whom this person was taken, which the card says. */
  remembers?: [string, Recipient];
};

/** How the message was asked for, which a send claims for the request. */
export type AskedAs = {
  key?: string;
  fromDraft?: true;
  /** What a request passed to a tool of Overseer's own, to do that after a late yes. Gone after it. */
  args?: Record<string, unknown>;
  /** It said what was different in an order, so its yes ends what they had approved before it. */
  isChanged?: true;
  /** Only for a purchase. The card says the rest of it. */
  order?: Pick<PurchaseOrder, "shop" | "price">;
  /**
   * How the turn that had the click of a purchase ended: with a result that settles whether it was
   * made, or without one. Neither, for as long as that goes on.
   */
  click?: "settled" | "unclear";
  /** The helper whose click that is, if it is not the operator's. */
  clickOf?: string;
  /** The owner has added something to the request since they answered. */
  isBeforeAddition?: true;
  /** By server, the salted sign-ins of the plugins that the helper had open as it asked for a purchase. */
  signIns?: Record<string, string>;
  /** The request has heard how its card ended. */
  isTold?: true;
};

/** Whose a card is that a request put up itself, with a tool of Overseer's own and no helper. */
export const ownWorker = (dispatchId: string) => `request:${dispatchId}`;
export const isOwnCard = ({ agentId, scope }: Pick<OpenCard, "agentId" | "scope">) =>
  agentId === ownWorker(scope.dispatchId);

export type OpenCard = {
  scope: DaemonToolScope;
  agentId: string;
  server: string;
  shown: OwnerCard;
  text: OpenCardText | undefined;
  /** What they said yes to, to say what is different if something is. It is never saved. */
  approved?: OutgoingMessage | string | undefined;
  /** Salted for this card alone. */
  salt: string;
  account: string;
  /** Recognises the call that the helper noted. Without one, nobody can repeat it. */
  call: string | undefined;
  asked: AskedAs;
  state: OpenCardState;
  closed?: CardClosed;
  since: number;
};

type Row = {
  scope: string;
  agent_id: string;
  server: string;
  shown: string;
  text: string | null;
  salt: string;
  account: string;
  call: string | null;
  asked: string;
  state: OpenCardState;
  closed: CardClosed | null;
  since: number;
};

/** Ends a helper's turn because the daemon stops or its plugin is replaced, not because of the owner. */
export const RESTARTING = Symbol("restarting");

export const cardAccount = (salt: string, account: string) => fingerprint({ salt, account });
export const cardCall = (
  salt: string,
  call: {
    plugin: string;
    server: string;
    tool: string;
    arguments: Record<string, unknown>;
    /** What was in each file that the arguments name. */
    files: readonly string[];
    /** What the plugin said that it is about. */
    details?: readonly ActionDetail[];
  },
) => fingerprint({ salt, call });

// Older releases treat every open_cards row as a helper with a foreign key in its event log.
const tables = ["open_cards", "own_open_cards"] as const;
const tableOf = (card: OpenCard) => (isOwnCard(card) ? "own_open_cards" : "open_cards");

/** Forgets the open cards of a session at a Reset. Safe before the table exists. */
export function purgeOpenCards(database: Database, sessionId: string): void {
  for (const table of tables)
    if (tableExists(database, table))
      database.query(`DELETE FROM ${table} WHERE voice_session_id = ?`).run(sessionId);
}

/** Whether a helper's work for these tasks still waits for an answer to a card, or for its message. */
export function openCardOf(
  database: Database,
  agentId: string,
  tasks: readonly string[],
): "waiting" | "approved" | undefined {
  if (!tableExists(database, "open_cards")) return undefined;
  const states = database
    .query<{ state: OpenCardState }, [string, string]>(
      `SELECT state FROM open_cards WHERE agent_id = ? AND state IN ('aside', 'approved')
         AND shown ->> 'taskId' IN (SELECT value FROM json_each(?))`,
    )
    .all(agentId, JSON.stringify(tasks));
  if (!states.length) return undefined;
  return states.some(({ state }) => state === "approved") ? "approved" : "waiting";
}

/**
 * Adds the helpers with such a card to work that is selected by its kind and ID. Since a restart they
 * are at work no more, but go on once the owner has answered.
 */
export const helpersOnCards = (database: Database): string =>
  tableExists(database, "open_cards")
    ? "UNION ALL SELECT 'helper', agent_id FROM open_cards WHERE state IN ('aside', 'approved')"
    : "";

/** How each card that can outlive the call that asked stands, for the records of its helper. */
export function openCardStates(database: Database): ReadonlyMap<string, OpenCardState> {
  if (!tableExists(database, "open_cards")) return new Map();
  return new Map(
    database
      .query<{ id: string; state: OpenCardState }, []>(
        "SELECT approval_id AS id, state FROM open_cards WHERE state != 'closed'",
      )
      .all()
      .map(({ id, state }) => [id, state]),
  );
}

/**
 * Cards that outlive their calls. A helper keeps the call in its transcript. A request
 * that asked itself keeps its arguments with the card. Both tables go with the session.
 */
export class OpenCardStore {
  constructor(private readonly database: Database) {
    for (const table of tables)
      database.exec(`
        CREATE TABLE IF NOT EXISTS ${table} (
          approval_id TEXT PRIMARY KEY,
          voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          server TEXT NOT NULL,
          shown TEXT NOT NULL,
          text TEXT,
          salt TEXT NOT NULL,
          account TEXT NOT NULL,
          call TEXT,
          asked TEXT NOT NULL,
          state TEXT NOT NULL,
          closed TEXT,
          since INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ${table}_session ON ${table} (voice_session_id);
      `);
  }

  all(): OpenCard[] {
    return this.database
      .query<Row, []>(`SELECT *, rowid FROM open_cards UNION ALL SELECT *, rowid FROM own_open_cards
        ORDER BY rowid`)
      .all()
      .map(toCard);
  }

  get(approvalId: string): OpenCard | undefined {
    const row = this.database
      .query<Row, [string]>(`SELECT * FROM open_cards WHERE approval_id = ?1
          UNION ALL SELECT * FROM own_open_cards WHERE approval_id = ?1`)
      .get(approvalId);
    return row ? toCard(row) : undefined;
  }

  add(card: OpenCard): void {
    this.database
      .query(`
        INSERT INTO ${tableOf(card)} (approval_id, voice_session_id, scope, agent_id, server, shown, text,
          salt, account, call, asked, state, since)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        card.shown.approvalId,
        card.shown.sessionId,
        JSON.stringify(card.scope),
        card.agentId,
        card.server,
        shownJson(card),
        card.text ? JSON.stringify(card.text) : null,
        card.salt,
        card.account,
        card.call ?? null,
        JSON.stringify(card.asked),
        card.state,
        card.since,
      );
  }

  forget(card: OpenCard): void {
    this.database
      .query(`DELETE FROM ${tableOf(card)} WHERE approval_id = ?`)
      .run(card.shown.approvalId);
  }

  /** Keeps what the operator was told of a card, or that its conversation went on in another thread. */
  note(card: OpenCard): void {
    this.database
      .query(`UPDATE ${tableOf(card)} SET shown = ?, scope = ? WHERE approval_id = ?`)
      .run(shownJson(card), JSON.stringify(card.scope), card.shown.approvalId);
  }

  /** The purchases that a request asked about, in the order in which each came to stand as it does. */
  orders(dispatchId: string): OpenCard[] {
    const of = "WHERE shown ->> 'isPurchase' AND scope ->> 'dispatchId' = ?1";
    return this.database
      .query<Row, [string]>(`SELECT *, rowid FROM open_cards ${of}
        UNION ALL SELECT *, rowid FROM own_open_cards ${of} ORDER BY since, rowid`)
      .all(dispatchId)
      .map(toCard);
  }

  /** The purchases that the owner declined, in any request. Each of these cards says when. */
  declinedOrders(): OpenCard[] {
    const declined = "WHERE closed = 'declined' AND shown ->> 'isPurchase'";
    return this.database
      .query<Row, []>(
        `SELECT * FROM open_cards ${declined} UNION ALL SELECT * FROM own_open_cards ${declined}`,
      )
      .all()
      .map(toCard);
  }

  /** The owner has added something to a request, which its answered purchases came before. */
  noteAddition(dispatchId: string): void {
    for (const card of this.orders(dispatchId))
      if (card.state === "used" || card.state === "closed")
        this.noteAsked(card, { isBeforeAddition: true });
  }

  /** Keeps what else is known by now of how a card was asked for and what came of it. */
  noteAsked(card: OpenCard, more: Partial<AskedAs>): void {
    Object.assign(card.asked, more);
    this.database
      .query(`UPDATE ${tableOf(card)} SET asked = json_patch(asked, ?) WHERE approval_id = ?`)
      .run(
        JSON.stringify(more, (_, value: unknown) => value ?? null),
        card.shown.approvalId,
      );
  }

  /** The cards of one request's own that it has yet to act on or to hear of. */
  untold(agentId: string): OpenCard[] {
    return this.database
      .query<Row, [string]>(
        `SELECT * FROM own_open_cards WHERE agent_id = ? AND state IN ('approved', 'closed')
           AND asked ->> 'isTold' IS NULL ORDER BY rowid`,
      )
      .all(agentId)
      .map(toCard);
  }

  /** The request knows by now how this one ended. */
  noteTold(approvalId: string): void {
    this.database
      .query(
        "UPDATE own_open_cards SET asked = json_set(asked, '$.isTold', json('true')) WHERE approval_id = ?",
      )
      .run(approvalId);
  }

  /** The request comes back for the calls that the owner approved, as it was cut off before them. */
  tellAgain(agentId: string): void {
    this.database
      .query(
        "UPDATE own_open_cards SET asked = json_remove(asked, '$.isTold') WHERE agent_id = ? AND state = 'approved'",
      )
      .run(agentId);
  }

  /**
   * Moves a card on, if it still stands as it did here. False if a Reset, a deletion or another
   * answer was faster. The text goes with the answer.
   */
  move(card: OpenCard, state: OpenCardState, closed?: CardClosed): boolean {
    const { changes } = this.database
      .query(`
        UPDATE ${tableOf(card)} SET state = ?1, closed = ?2, since = ?3, shown = ?4,
          text = CASE WHEN ?1 IN ('up', 'aside') THEN text END,
          asked = CASE WHEN ?1 IN ('used', 'closed') THEN json_remove(asked, '$.args') ELSE asked END
        WHERE approval_id = ?5 AND state = ?6
      `)
      .run(state, closed ?? null, Date.now(), shownJson(card), card.shown.approvalId, card.state);
    return changes > 0;
  }
}

/** Whom it is for stays, as with an approved card. What the message says does not. */
const shownJson = ({ shown }: OpenCard) => JSON.stringify({ ...shown, said: undefined });

const toCard = (row: Row): OpenCard => ({
  scope: JSON.parse(row.scope) as DaemonToolScope,
  agentId: row.agent_id,
  server: row.server,
  shown: JSON.parse(row.shown) as OwnerCard,
  text: row.text === null ? undefined : (JSON.parse(row.text) as OpenCardText),
  salt: row.salt,
  account: row.account,
  call: row.call ?? undefined,
  asked: JSON.parse(row.asked) as AskedAs,
  state: row.state,
  ...(row.closed && { closed: row.closed }),
  since: row.since,
});
