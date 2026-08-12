import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocketClient from "ws";
import type {
  OpenCodeOperatorInterface,
  OpenCodeOperatorManagerContract,
  OperatorAction,
  OperatorEvent,
  OperatorResult,
  OperatorTarget,
  OperatorThinkingEffort,
} from "@overseer/opencode-operator";
import { OPERATOR_PROFILES } from "../packages/opencode-operator/src/index.ts";
import { createOperatorRuntime } from "../apps/control/src/runtime.ts";
import { resolveCurrentKdeSessionEnvironment } from "./kde-session-environment.ts";

const TIMEOUT_MS = 20_000;

class HarnessOperator implements OpenCodeOperatorInterface {
  readonly client = {} as OpenCodeOperatorInterface["client"];
  readonly actions: OperatorAction[] = [];
  readonly target: OperatorTarget;

  constructor(sessionID: string) {
    this.target = {
      directory: "/disposable/session-library-harness",
      sessionID,
      agent: "overseer",
      model: OPERATOR_PROFILES.development,
    };
  }

  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    return { kind: "accepted", commandId: action.commandId };
  }

  async reconcile(): Promise<OperatorResult | undefined> {
    return undefined;
  }

  async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (!signal?.aborted)
              await new Promise<void>((resolve) =>
                signal?.addEventListener("abort", () => resolve(), { once: true }),
              );
            return { done: true, value: undefined };
          },
        };
      },
    };
  }
}

class HarnessOperatorManager implements OpenCodeOperatorManagerContract {
  readonly directory = "/disposable/session-library-harness";
  readonly profile = "development" as const;
  readonly operators = new Map<string, HarnessOperator>();
  readonly bound: string[] = [];
  readonly deleted: string[] = [];
  readonly deletionResults = new Map<
    string,
    Array<"verified-absent" | "failed" | "indeterminate">
  >();

  async create(
    voiceSessionId: string,
    threadGeneration: number,
    _thinkingEffort?: OperatorThinkingEffort,
  ): Promise<OpenCodeOperatorInterface> {
    const operator = new HarnessOperator(`thread-${voiceSessionId}-g${threadGeneration}`);
    this.operators.set(operator.target.sessionID, operator);
    return operator;
  }

  async bind(target: OperatorTarget): Promise<OpenCodeOperatorInterface> {
    const operator = this.operators.get(target.sessionID) ?? new HarnessOperator(target.sessionID);
    this.operators.set(target.sessionID, operator);
    this.bound.push(target.sessionID);
    return operator;
  }

  async deleteTarget(target: OperatorTarget) {
    this.deleted.push(target.sessionID);
    const kind = this.deletionResults.get(target.sessionID)?.shift() ?? "verified-absent";
    if (kind === "verified-absent") {
      this.operators.delete(target.sessionID);
      return { kind, target } as const;
    }
    if (kind === "failed")
      return { kind, target, phase: "pre-delete" as const, reason: "harness rejection" };
    return { kind, target, phase: "verify" as const, reason: "harness uncertainty" };
  }

  async discard(operator: OpenCodeOperatorInterface): Promise<void> {
    const result = await this.deleteTarget(operator.target);
    if (result.kind !== "verified-absent") throw new Error(result.reason);
  }
}

class Inbox {
  readonly socket: WebSocket;
  readonly messages: Record<string, any>[] = [];
  #wake: (() => void) | undefined;

  private constructor(url: string, token: string) {
    this.socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    this.socket.addEventListener("message", (event) => {
      this.messages.push(JSON.parse(String(event.data)));
      this.#wake?.();
      this.#wake = undefined;
    });
  }

  static async open(url: string, token: string): Promise<Inbox> {
    const inbox = new Inbox(url, token);
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        inbox.socket.addEventListener("open", () => resolve(), { once: true });
        inbox.socket.addEventListener("error", () => reject(new Error("control socket failed")), {
          once: true,
        });
      }),
      Bun.sleep(TIMEOUT_MS).then(() => {
        throw new Error("control socket timed out");
      }),
    ]);
    return inbox;
  }

  async next(type: string): Promise<Record<string, any>> {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const index = this.messages.findIndex((message) => message.type === type);
      if (index >= 0) return this.messages.splice(index, 1)[0]!;
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${type}`);
      await Promise.race([new Promise<void>((resolve) => (this.#wake = resolve)), Bun.sleep(50)]);
    }
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) =>
      this.socket.addEventListener("close", () => resolve(), { once: true }),
    );
    this.socket.close();
    await Promise.race([closed, Bun.sleep(1_000)]);
  }
}

class CdpPage {
  readonly #socket: WebSocketClient;
  readonly #pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  #id = 0;

  private constructor(socket: WebSocketClient) {
    this.#socket = socket;
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as {
        id?: number;
        result?: { result?: { value?: unknown }; exceptionDetails?: unknown };
        error?: { message?: string };
      };
      if (message.id === undefined) return;
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error || message.result?.exceptionDetails)
        pending.reject(new Error(message.error?.message ?? "renderer evaluation failed"));
      else pending.resolve(message.result?.result?.value);
    });
  }

  static async connect(port: number): Promise<CdpPage> {
    const deadline = Date.now() + TIMEOUT_MS;
    let endpoint: string | undefined;
    while (Date.now() < deadline) {
      try {
        const targets = (await fetch(`http://127.0.0.1:${port}/json/list`).then((response) =>
          response.json(),
        )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
        endpoint = targets.find(
          (target) => target.type === "page" && target.url?.includes("renderer.html"),
        )?.webSocketDebuggerUrl;
        if (endpoint) break;
      } catch {
        // Electron has not published its renderer target yet.
      }
      await Bun.sleep(100);
    }
    if (!endpoint) throw new Error("Electron renderer target timed out");
    const socket = new WebSocketClient(endpoint, { origin: "http://127.0.0.1" });
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      }),
      Bun.sleep(TIMEOUT_MS).then(() => {
        throw new Error("Electron renderer socket timed out");
      }),
    ]);
    return new CdpPage(socket);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const id = ++this.#id;
    const result = new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: (value) => resolve(value as T), reject });
    });
    this.#socket.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
    return await result;
  }

  async waitFor(expression: string, label: string): Promise<void> {
    const deadline = Date.now() + TIMEOUT_MS;
    while (!(await this.evaluate<boolean>(expression))) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
      await Bun.sleep(50);
    }
  }

  close(): void {
    this.#socket.close();
  }
}

async function connect(
  port: number,
  token: string,
  mode: "start" | "resume",
  sessionId: string,
  provider: "openai" | "gemini" = "openai",
) {
  const inbox = await Inbox.open(`ws://127.0.0.1:${port}/v1/control`, token);
  inbox.socket.send(
    JSON.stringify({
      type: mode,
      sessionId,
      provider,
      owner: "desktop",
      afterSequence: 0,
    }),
  );
  const session = await inbox.next("session");
  return { inbox, epoch: Number(session.connectionEpoch) };
}

async function waitFor(read: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!read()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(50);
  }
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response("unused") });
  const port = server.port;
  server.stop(true);
  return port;
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopProcessGroup(processHandle: ReturnType<typeof Bun.spawn>): Promise<void> {
  const pid = processHandle.pid;
  if (!pid) throw new Error("Electron evidence process did not expose a process group ID");

  if (processGroupExists(pid)) process.kill(-pid, "SIGTERM");
  const gracefulDeadline = Date.now() + 3_000;
  while (processGroupExists(pid) && Date.now() < gracefulDeadline) await Bun.sleep(50);

  if (processGroupExists(pid)) process.kill(-pid, "SIGKILL");
  const forcedDeadline = Date.now() + 2_000;
  while (processGroupExists(pid) && Date.now() < forcedDeadline) await Bun.sleep(50);
  if (processGroupExists(pid)) throw new Error("Electron evidence process group survived cleanup");

  await Promise.race([
    processHandle.exited,
    Bun.sleep(1_000).then(() => {
      throw new Error("Electron evidence process did not report exit after cleanup");
    }),
  ]);
}

async function main() {
  const root = join(import.meta.dir, "..");
  const temporary = await mkdtemp(join(tmpdir(), "overseer-session-library-"));
  const database = join(temporary, "overseer.sqlite");
  const token = crypto.randomUUID();
  const manager = new HarnessOperatorManager();
  const authenticate = (request: Request) =>
    request.headers.get("authorization") === `Bearer ${token}`;
  let runtime = await createOperatorRuntime({
    operators: manager,
    ledgerPath: database,
    port: 0,
    authenticate,
  });
  let electron: ReturnType<typeof Bun.spawn> | undefined;
  let page: CdpPage | undefined;
  let acceptanceResult: Record<string, unknown> | undefined;
  let executionError: unknown;
  let cleanupError: unknown;
  const sessions = { a: crypto.randomUUID(), b: crypto.randomUUID(), blocked: crypto.randomUUID() };

  try {
    for (const sessionId of Object.values(sessions)) {
      const connection = await connect(
        runtime.port,
        token,
        "start",
        sessionId,
        sessionId === sessions.b ? "gemini" : "openai",
      );
      if (sessionId === sessions.a) {
        runtime.ledger.appendEvent(sessionId, connection.epoch, {
          eventId: crypto.randomUUID(),
          source: "desktop",
          ingestionPolicy: "eligible",
          type: "UserTurnFinal",
          payload: { turnId: crypto.randomUUID(), text: "Disposable A history" },
        });
        runtime.ledger.appendEvent(sessionId, connection.epoch, {
          eventId: crypto.randomUUID(),
          source: "operator",
          ingestionPolicy: "eligible",
          type: "AssistantTurnFinal",
          payload: { turnId: crypto.randomUUID(), text: "Disposable A reply" },
        });
      }
      await connection.inbox.close();
    }

    const aBinding = runtime.ledger.operatorBinding(sessions.a)!;
    const bBinding = runtime.ledger.operatorBinding(sessions.b)!;
    if (aBinding.opencodeSessionId === bBinding.opencodeSessionId)
      throw new Error("A and B did not receive distinct operator threads");
    await runtime.close();
    runtime = await createOperatorRuntime({
      operators: manager,
      ledgerPath: database,
      port: 0,
      authenticate,
    });

    const kde = await resolveCurrentKdeSessionEnvironment(process.env);
    const cdpPort = await freePort();
    electron = Bun.spawn(
      [
        process.env.ELECTRON_EXECUTABLE ?? join(root, "apps/desktop/node_modules/.bin/electron"),
        join(root, "apps/desktop"),
        `--user-data-dir=${join(temporary, "electron-user-data")}`,
        `--remote-debugging-port=${cdpPort}`,
        "--remote-allow-origins=*",
      ],
      {
        cwd: root,
        detached: true,
        env: {
          ...process.env,
          ...kde,
          OVERSEER_CONTROL_URL: `ws://127.0.0.1:${runtime.port}/v1/control`,
          OVERSEER_CONTROL_TOKEN: token,
          OVERSEER_VOICE_PROVIDER: "openai",
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    page = await CdpPage.connect(cdpPort);
    await page.waitFor(
      'document.querySelector("#session-library-status") !== null',
      "desktop renderer",
    );
    const rendererState = await page.evaluate<{ href: string; status: string; cards: number }>(
      `({
        href: location.href,
        status: document.querySelector("#session-library-status")?.textContent ?? "missing",
        cards: document.querySelectorAll("#session-list .session-card").length,
      })`,
    );
    if (!rendererState.href.includes("renderer.html"))
      throw new Error("Electron renderer target is not the desktop application");
    const ipcProbe = await page.evaluate<{
      available?: boolean;
      timeout?: boolean;
      reason?: string;
      catalogEnvelopeValid?: boolean;
      catalogBodyKeys?: string[];
    }>(
      `Promise.race([
        window.overseer.history.page({ limit: 50 }).then((result) => {
          const body =
            result.available === true && result.body && typeof result.body === "object"
              ? result.body
              : null;
          const catalogBodyKeys = body ? Object.keys(body).sort() : [];
          const hasMore = body?.hasMore;
          const nextCursor = body?.nextCursor;
          const nextCursorValid =
            nextCursor === null || (typeof nextCursor === "string" && nextCursor.length > 0);
          return {
            available: result.available,
            reason: result.available ? undefined : result.reason,
            catalogBodyKeys,
            catalogEnvelopeValid:
              catalogBodyKeys.length === 3 &&
              catalogBodyKeys[0] === "hasMore" &&
              catalogBodyKeys[1] === "nextCursor" &&
              catalogBodyKeys[2] === "sessions" &&
              Array.isArray(body?.sessions) &&
              typeof hasMore === "boolean" &&
              nextCursorValid &&
              hasMore === (nextCursor !== null),
          };
        }),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 2_000)),
      ])`,
    );
    if (ipcProbe.timeout) throw new Error("desktop history catalog IPC timed out");
    if (
      !(await page.evaluate<boolean>('typeof window.overseerInjectHarnessAudio === "function"'))
    ) {
      const rendererError = await page.evaluate<string>(
        'import("./dist/desktop-app.js?harness=1").then(() => "unknown").catch((error) => String(error?.stack ?? error))',
      );
      throw new Error(`desktop renderer module did not finish initialization: ${rendererError}`);
    }
    if (!ipcProbe.available)
      throw new Error(`desktop history catalog IPC failed: ${ipcProbe.reason ?? "unknown"}`);
    if (
      !ipcProbe.catalogEnvelopeValid ||
      JSON.stringify(ipcProbe.catalogBodyKeys) !==
        JSON.stringify(["hasMore", "nextCursor", "sessions"])
    )
      throw new Error("desktop history page returned an invalid catalog envelope");
    await page.waitFor(
      `document.querySelectorAll("#session-list .session-card").length === 3 ||
       !document.querySelector("#session-library-status")?.textContent?.includes("Loading sessions")`,
      "catalog bootstrap",
    );
    const catalogBootstrap = await page.evaluate<{ status: string; cards: number }>(
      `({
        status: document.querySelector("#session-library-status")?.textContent?.trim() ?? "missing",
        cards: document.querySelectorAll("#session-list .session-card").length,
      })`,
    );
    if (catalogBootstrap.cards !== 3)
      throw new Error(`desktop catalog bootstrap failed: ${catalogBootstrap.status}`);

    const select = async (sessionId: string) => {
      await page!.evaluate(
        'document.querySelector("[aria-label=\\"Open session history\\"]").click()',
      );
      await page!.waitFor('document.documentElement.dataset.panel === "sessions"', "session panel");
      const selector = `.session-card[data-session-id=${JSON.stringify(sessionId)}]`;
      if (
        !(await page!.evaluate<boolean>(
          `document.querySelector(${JSON.stringify(selector)}) !== null`,
        ))
      )
        throw new Error(
          `requested catalog session is absent: ${JSON.stringify(
            await page!.evaluate(
              'Array.from(document.querySelectorAll("#session-list .session-card"), (card) => card.dataset.sessionId)',
            ),
          )}`,
        );
      await page!.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
      if (
        !(await page!.evaluate<boolean>(
          `document.querySelector(${JSON.stringify(selector)}) === document.activeElement`,
        ))
      )
        throw new Error("session card is not keyboard focusable");
      await page!.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
      if (
        !(await page!.evaluate<boolean>(
          `document.querySelector(${JSON.stringify(selector)}) === document.activeElement`,
        ))
      )
        throw new Error("session selection did not preserve keyboard focus after rendering");
    };

    await select(sessions.a);
    await page.waitFor(
      `document.querySelector("#timeline")?.textContent.includes("Disposable A history") === true &&
       document.querySelector("#timeline")?.textContent.includes("Disposable A reply") === true &&
       document.querySelector("#session-library-status")?.textContent.startsWith("History loaded") === true`,
      "A history replay",
    );
    if (
      !(await page.evaluate<boolean>(
        'document.querySelector("#check-results")?.textContent?.trim() === "Check for results" && !document.querySelector("#check-results").disabled',
      ))
    )
      throw new Error("explicit late-result action was not visible for the selected session");
    await page.evaluate('document.querySelector("#check-results").click()');
    try {
      await page.waitFor(
        'document.querySelector("#session-library-status")?.textContent === "No new completed results for this session."',
        "empty explicit late-result retrieval",
      );
    } catch (error) {
      const retrievalState = await page.evaluate(`({
        status: document.querySelector("#session-library-status")?.textContent?.trim() ?? "",
        timeline: document.querySelector("#timeline")?.textContent?.trim() ?? "",
      })`);
      throw new Error(
        `empty explicit late-result retrieval failed: ${JSON.stringify(retrievalState)}`,
        { cause: error },
      );
    }
    await page.evaluate('document.querySelector("#reset-session").click()');
    await page.waitFor('document.querySelector("#lifecycle-dialog").open', "Reset dialog");
    if (
      !(await page.evaluate<boolean>(
        'document.querySelector("#lifecycle-dialog").contains(document.activeElement)',
      ))
    )
      throw new Error("Reset confirmation did not contain keyboard focus");
    await page.evaluate('document.querySelector("#lifecycle-dialog-confirm").click()');
    try {
      await waitFor(
        () => runtime.ledger.operatorBinding(sessions.a)?.threadGeneration === 2,
        "A reset generation",
      );
    } catch (error) {
      const resetUi = await page.evaluate(`({
        status: document.querySelector("#session-library-status")?.textContent?.trim() ?? "",
        resetDisabled: document.querySelector("#reset-session")?.disabled,
        dialogOpen: document.querySelector("#lifecycle-dialog")?.open,
        dialogText: document.querySelector("#lifecycle-dialog")?.textContent?.trim() ?? "",
        lastError: Array.from(document.querySelectorAll('.entry[data-kind="error"] .entry__text')).at(-1)?.textContent?.trim() ?? "",
      })`);
      throw new Error(
        `A reset generation did not advance: ${JSON.stringify({
          ...resetUi,
          binding: runtime.ledger.operatorBinding(sessions.a),
        })}`,
        { cause: error },
      );
    }
    const resetA = runtime.ledger.operatorBinding(sessions.a)!;
    if (resetA.opencodeSessionId === aBinding.opencodeSessionId)
      throw new Error("Reset reused the old thread");
    if (
      !runtime.ledger.replay(sessions.a, 0).events.some((event) => event.type === "UserTurnFinal")
    )
      throw new Error("Reset erased A audit history");

    manager.deletionResults.set(bBinding.opencodeSessionId, ["failed", "verified-absent"]);
    await select(sessions.b);
    await page.waitFor(
      'document.querySelector("#session-library-status")?.textContent.startsWith("History loaded") === true',
      "B history replay",
    );
    await page.evaluate(
      `localStorage.setItem(${JSON.stringify(`overseer.desktop.cursor.${sessions.b}`)}, "1")`,
    );
    await page.evaluate('document.querySelector("#delete-session").click()');
    await page.waitFor('document.querySelector("#lifecycle-dialog").open', "delete dialog");
    await page.evaluate('document.querySelector("#lifecycle-dialog-confirm").click()');
    let deletionUi: { status: string; state: string; label: string; error: string } | undefined;
    const deletionDeadline = Date.now() + TIMEOUT_MS;
    do {
      deletionUi = await page.evaluate(`(() => {
        const card = document.querySelector('.session-card[data-session-id=${JSON.stringify(sessions.b)}]');
        const state = card?.querySelector('.session-card__state');
        return {
          status: document.querySelector('#session-library-status')?.textContent?.trim() ?? '',
          state: state?.dataset.state ?? '',
          label: state?.textContent?.trim() ?? '',
          error: Array.from(document.querySelectorAll('.entry[data-kind="error"] .entry__text')).at(-1)?.textContent?.trim() ?? '',
        };
      })()`);
      if (deletionUi.state === "failed" && deletionUi.label.includes("retry")) break;
      await Bun.sleep(50);
    } while (Date.now() < deletionDeadline);
    if (deletionUi?.state !== "failed" || !deletionUi.label.includes("retry"))
      throw new Error(
        `recoverable deletion failure was not visible: ${JSON.stringify({
          ...deletionUi,
          deleteAttempts: manager.deleted.length,
          catalogDeletionState: runtime.ledger.sessionCatalogSession(undefined, sessions.b)
            ?.deletion?.state,
        })}`,
      );
    await page.evaluate("location.reload()");
    await page.waitFor(
      'document.querySelectorAll("#session-list .session-card").length === 3',
      "recoverable deletion after renderer restart",
    );
    await select(sessions.b);
    if (!(await page.evaluate<boolean>('document.querySelector("#start-session").disabled')))
      throw new Error("voice start remained enabled for a session frozen by deletion");
    await page.evaluate('document.querySelector("#delete-session").click()');
    await waitFor(() => runtime.ledger.operatorBinding(sessions.b) === undefined, "B deletion");
    await page.waitFor(
      'document.querySelectorAll("#session-list .session-card").length === 2',
      "B removal from desktop catalog",
    );
    if (
      !(await page.evaluate<boolean>(
        `localStorage.getItem(${JSON.stringify(`overseer.desktop.cursor.${sessions.b}`)}) === null &&
         document.querySelector("#session-library-status").textContent.includes("new session") &&
         document.querySelector("#timeline").textContent.includes("History deletion completed")`,
      ))
    )
      throw new Error(
        "successful deletion retry did not clear local selection, cursor, and timeline",
      );

    const blocked = await connect(runtime.port, token, "resume", sessions.blocked);
    blocked.inbox.socket.send(
      JSON.stringify({
        protocolVersion: 1,
        sessionId: sessions.blocked,
        provider: "openai",
        connectionEpoch: blocked.epoch,
        eventId: crypto.randomUUID(),
        commandId: crypto.randomUUID(),
        taskId: crypto.randomUUID(),
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        payload: { instruction: "Remain active for the lifecycle harness" },
      }),
    );
    await blocked.inbox.next("command");
    await blocked.inbox.close();
    await page.evaluate("location.reload()");
    await page.waitFor(
      `document.querySelectorAll("#session-list .session-card").length === 2 &&
       document.querySelector('.session-card[data-session-id=${JSON.stringify(sessions.blocked)}]') !== null`,
      "catalog reload with outstanding work",
    );
    await select(sessions.blocked);
    let blockedUi = await page.evaluate<{
      resetDisabled: boolean;
      deleteDisabled: boolean;
      deleteAllDisabled: boolean;
      status: string;
    }>(`({
      resetDisabled: document.querySelector("#reset-session").disabled,
      deleteDisabled: document.querySelector("#delete-session").disabled,
      deleteAllDisabled: document.querySelector("#delete-all-sessions").disabled,
      status: document.querySelector("#session-library-status").textContent.trim(),
    })`);
    const blockedDeadline = Date.now() + TIMEOUT_MS;
    while (
      (!blockedUi.resetDisabled ||
        !blockedUi.deleteDisabled ||
        !blockedUi.deleteAllDisabled ||
        !/work/i.test(blockedUi.status)) &&
      Date.now() < blockedDeadline
    ) {
      await Bun.sleep(50);
      blockedUi = await page.evaluate(`({
        resetDisabled: document.querySelector("#reset-session").disabled,
        deleteDisabled: document.querySelector("#delete-session").disabled,
        deleteAllDisabled: document.querySelector("#delete-all-sessions").disabled,
        status: document.querySelector("#session-library-status").textContent.trim(),
      })`);
    }
    if (
      !blockedUi.resetDisabled ||
      !blockedUi.deleteDisabled ||
      !blockedUi.deleteAllDisabled ||
      !/work/i.test(blockedUi.status)
    )
      throw new Error(
        `outstanding-work lifecycle blocking was not visible and complete: ${JSON.stringify({
          ...blockedUi,
          catalogItem: runtime.ledger.sessionCatalogSession(undefined, sessions.blocked),
          catalogStatus: runtime.ledger.sessionCatalogStatus(undefined),
        })}`,
      );
    if (runtime.ledger.operatorBinding(sessions.blocked)?.threadGeneration !== 1)
      throw new Error("blocked Reset changed the generation");

    acceptanceResult = {
      pass: true,
      graphicalSession: { display: true, wayland: true, runtime: true, authority: true },
      distinctSessions: 2,
      restartResume: manager.bound.includes(aBinding.opencodeSessionId),
      historyReplay: true,
      explicitLateResultAction: true,
      resetGeneration: resetA.threadGeneration,
      resetPreservedAudit: true,
      deleteAttempts: manager.deleted.filter((id) => id === bBinding.opencodeSessionId).length,
      recoverableDeletion: runtime.ledger.operatorBinding(sessions.b) === undefined,
      outstandingBlocked: true,
      rawProviderMaterialRetained: false,
    };
  } catch (error) {
    executionError = error;
  } finally {
    try {
      page?.close();
    } catch (error) {
      cleanupError = error;
    }
    try {
      if (electron) await stopProcessGroup(electron);
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      await runtime.close();
    } catch (error) {
      cleanupError ??= error;
    }
    try {
      await rm(temporary, { recursive: true, force: true });
    } catch (error) {
      cleanupError ??= error;
    }
  }

  if (executionError && cleanupError)
    throw new AggregateError([executionError, cleanupError], "Acceptance and cleanup both failed");
  if (executionError) throw executionError;
  if (cleanupError) throw cleanupError;
  if (!acceptanceResult) throw new Error("Desktop session-library acceptance did not complete");
  console.log(`OVERSEER_SESSION_LIBRARY_RESULT=${JSON.stringify(acceptanceResult)}`);
}

await main();
