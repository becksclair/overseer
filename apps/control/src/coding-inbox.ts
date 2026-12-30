import {
  type CommandEnvelope,
  type ConversationCard,
  conversationCardSchema,
  type PhoneInboxItem,
  type VoiceLocale,
} from "@overseer/protocol";
import type { CodingAnswers, CodingQuestion } from "@overseer/t3-operator";
import { cardLanguage } from "./card-language.ts";
import { answersFor, answerText, askedOf, chosenIn } from "./coding-answers.ts";
import { questionText } from "./coding-ends.ts";
import { codingQuestion } from "./coding-starts.ts";
import type { CommandOutcome, Ledger } from "./ledger.ts";
import { tableExists } from "./main-conversation.ts";
import { isStoppedWithRequest } from "./worker-jobs.ts";
import type { AnswerEnd, SentAnswer } from "./worker-lane.ts";

type QuestionCard = Extract<ConversationCard, { kind: "question" }>;
type QuestionRespond = Extract<CommandEnvelope, { type: "QuestionRespond" }>;

/** A phone closes its connection on a frame of 256 KiB. The item says where to read a longer one. */
const CARD_BYTES = 200_000;
/**
 * Whether the apps take it. One card that they refuse would cost them all the others, so what T3 said
 * has to fit their schema.
 */
const isShowable = (card: QuestionCard) =>
  Buffer.byteLength(JSON.stringify(card)) <= CARD_BYTES &&
  conversationCardSchema.safeParse(card).success;

/** `outdone`: another answer counted, or the job was stopped. */
type NotTaken = Exclude<AnswerEnd, "answered" | "over"> | "outdone";
const TEXTS: Record<VoiceLocale, Record<NotTaken, string>> = {
  en: {
    closed: "This question no longer waits for an answer, so yours was not sent.",
    unsent: "Your answer was not sent because the job cannot be reached. Please try again later.",
    refused: "T3 Code did not take your answer. The question still waits.",
    outdone: "This question is over, and this answer did not count.",
    unconfirmed:
      "T3 Code has not confirmed your answer. You can send it again. Only the first one that arrives counts.",
  },
  "es-ES": {
    closed: "Esta pregunta ya no espera respuesta, así que la tuya no se ha enviado.",
    unsent:
      "Tu respuesta no se ha enviado porque no se puede acceder al trabajo. Inténtalo más tarde.",
    refused: "T3 Code no ha aceptado tu respuesta. La pregunta sigue esperando.",
    outdone: "Esta pregunta ya está cerrada y esta respuesta no ha contado.",
    unconfirmed:
      "T3 Code no ha confirmado tu respuesta. Puedes enviarla otra vez. Solo cuenta la primera que llegue.",
  },
  "it-IT": {
    closed: "La domanda non è più in attesa di risposta, quindi la tua risposta non è partita.",
    unsent: "La tua risposta non è partita perché il lavoro non è accessibile. Riprova più tardi.",
    refused: "T3 Code non ha accettato la tua risposta. La domanda è ancora aperta.",
    outdone: "La domanda è già chiusa e questa risposta non è stata presa in considerazione.",
    unconfirmed:
      "T3 Code non ha confermato la tua risposta. Puoi inviarla di nuovo. Conta solo la prima che arriva.",
  },
};

/** Says to the owner what became of their answer, in their language. */
export class AnswerNotTaken extends Error {}

/**
 * What the owner answers in the inbox to what a coding job asks. The lane sends it, and the receipt
 * of the command says what became of it, also after a restart.
 */
export class CodingInbox {
  readonly #underWay = new Map<string, Promise<AnswerEnd>>();

  constructor(
    private readonly options: {
      ledger: Ledger;
      send: (
        key: string,
        answers: CodingAnswers,
        current: () => boolean,
        sent: SentAnswer,
      ) => Promise<AnswerEnd>;
      /** Reads the thread again, which closes a question that it no longer lists. */
      look: (key: string) => Promise<void>;
      onError?: ((error: unknown) => void) | undefined;
    },
  ) {}

  /** The questions that wait now and can be answered from here, each with its item. */
  cards(): { item: PhoneInboxItem; card: QuestionCard }[] {
    const { ledger } = this.options;
    const { database } = ledger;
    if (!tableExists(database, "coding_questions")) return [];
    const open = database
      .query<
        {
          key: string;
          content: string;
          job_id: string;
          session_id: string;
          thread_id: string;
          thread_generation: number;
        },
        []
      >(
        `SELECT dedupe_key AS key, content, job.job_id, session_id, thread_id, thread_generation
         FROM coding_questions JOIN coding_worker_jobs job USING (job_id)
         LEFT JOIN coding_job_starts start USING (job_id)
         WHERE content <> '' AND request_id <> '' AND state = 'open' AND NOT coalesce(stopping, 0)
         ORDER BY coding_questions.rowid`,
      )
      .all();
    return open.flatMap(({ key, content, ...job }) => {
      const { session_id: sessionId, job_id: taskId } = job;
      const asked = askedOf(key, content);
      const item = ledger.phoneErrands.currentInboxItem(key);
      if (!asked || !item || !ledger.isCurrentGeneration(sessionId, job.thread_generation))
        return [];
      if (isStoppedWithRequest(database, job)) return [];
      const connectionEpoch = ledger.actionSession(sessionId)?.epoch ?? 1;
      const card: QuestionCard = {
        sessionId,
        connectionEpoch,
        cardId: key,
        taskId,
        language: cardLanguage(ledger, sessionId),
        kind: "question",
        card: asked,
      };
      return isShowable(card) ? { item, card } : [];
    });
  }

  /**
   * Sends an answer, or says what became of one that was given before. Throws what the owner reads
   * if it did not count. `isAllowed` is asked again just before it goes out.
   */
  async answer(
    command: QuestionRespond,
    lookup: boolean,
    isAllowed: () => boolean,
  ): Promise<{ duplicate: boolean; outcome: CommandOutcome }> {
    const { ledger } = this.options;
    const { commandId, payload, sessionId } = command;
    const texts = TEXTS[cardLanguage(ledger, sessionId)];
    const key = payload.questionId;
    const known = ledger.commandResult(command);
    const running = this.#underWay.get(commandId);
    if (running || known) {
      const end = await running;
      if (end) return this.#result(command, end, true);
      if (known!.outcome.status === "indeterminate")
        await this.options.look(key).catch((error) => this.options.onError?.(error));
      return this.#result(command, this.#endOf(command, key), true);
    }
    if (lookup) throw new AnswerNotTaken(this.#isOpen(key) ? texts.unsent : texts.closed);
    const content = codingQuestion(ledger.database, key)?.content;
    if (!content) throw new AnswerNotTaken(texts.closed);
    const question = JSON.parse(content) as CodingQuestion;
    const chosen = chosenIn(question, payload.answers);
    const answers = answersFor(question, chosen);
    if (!answers) throw new Error("Answer each question before sending.");

    const text = answerText(question, chosen);
    let isSent = false;
    const sending = this.options
      .send(key, answers, isAllowed, {
        text,
        sends: () => {
          ledger.reserveCodingAnswer(command, {
            asked: questionText(question) || content,
            answer: text,
          });
          isSent = true;
        },
        arrived: () => ledger.completeCodingAnswer(command, "succeeded"),
      })
      .catch((error: unknown): AnswerEnd => {
        this.options.onError?.(error);
        return isSent ? "unconfirmed" : "unsent";
      });
    this.#underWay.set(commandId, sending);
    try {
      const end = await sending;
      if (end === "refused") ledger.completeCodingAnswer(command, "failed");
      // T3 surely has nothing of it, so nothing may say later that it went out.
      if (end === "unsent" && isSent) ledger.withdrawCodingAnswer(command);
      return this.#result(command, end, false);
    } finally {
      this.#underWay.delete(commandId);
    }
  }

  #isOpen = (key: string) => !!codingQuestion(this.options.ledger.database, key)?.content;

  /** What became of an answer that has a receipt. */
  #endOf(command: QuestionRespond, key: string): AnswerEnd | "outdone" {
    const { status } = this.options.ledger.commandResult(command)!.outcome;
    if (status === "succeeded") return "answered";
    if (status === "failed") return this.#isOpen(key) ? "refused" : "outdone";
    return this.#isOpen(key) ? "unconfirmed" : "over";
  }

  #result(command: QuestionRespond, end: AnswerEnd | "outdone", duplicate: boolean) {
    if (end !== "answered" && end !== "over")
      throw new AnswerNotTaken(TEXTS[cardLanguage(this.options.ledger, command.sessionId)][end]);
    return { duplicate, outcome: this.options.ledger.commandResult(command)!.outcome };
  }
}
