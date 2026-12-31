/** The storage has failed if it does not answer for so long. */
const ANSWER_MS = 5_000;
export class NotStored extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "The storage failed", { cause });
  }
}
export async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("The storage does not answer"));
    }, ANSWER_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Does one thing with the database. The connection is always closed at the end: a transaction that
 * failed can stay open in WebKit without a word, and would keep everybody else waiting.
 */
export async function transact<T>(
  name: "unsent" | "history" | "dictation",
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
) {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  let isOver = false;
  let database: IDBDatabase | undefined;
  let transaction: IDBTransaction | undefined;
  function close() {
    database?.close();
    database = undefined;
  }
  try {
    const opening = indexedDB.open(`overseer-${name}`, 1);
    opening.addEventListener("upgradeneeded", () => opening.result.createObjectStore(name));
    opening.addEventListener("error", () => reject(opening.error));
    opening.addEventListener("success", () => {
      database = opening.result;
      if (isOver) return close();
      let failure: unknown;
      try {
        const current = database.transaction(name, mode);
        transaction = current;
        let request: IDBRequest<T>;
        current.addEventListener("abort", () => reject(new NotStored(failure ?? current.error)));
        current.addEventListener("complete", () => {
          if (failure) reject(failure);
          else resolve(request.result);
        });
        // An error may precede an abort, a commit, or no further event at all.
        current.addEventListener("error", () => {
          failure ??= current.error ?? new Error("The storage failed");
          close();
        });
        request = work(current.objectStore(name));
        request.addEventListener("error", () => {
          failure = request.error;
          close();
        });
      } catch (error) {
        if (!transaction) return reject(error);
        failure = error;
        try {
          transaction.abort();
        } catch {
          // It may already be committing.
          reject(error);
        }
      }
    });
    return await inTime(promise);
  } catch (error) {
    if (!transaction) throw new NotStored(error);
    throw error;
  } finally {
    isOver = true;
    close();
  }
}
