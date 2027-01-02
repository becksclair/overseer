/** Everything that Overseer can bind, made up behind the real definitions of its tools. */
import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { CodingWorkerHost } from "@overseer/t3-operator";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { watchVideoTool } from "./watch-video.ts";
import { connectedReads } from "./connected-reads.ts";
import { fastmailRead } from "./fastmail-read.ts";
import { gmailLabelRead } from "./gmail-label-read.ts";
import { googleCalendarRead } from "./google-calendar-read.ts";
import { googleContactsRead } from "./google-contacts-read.ts";
import { googleDriveRead } from "./google-drive-read.ts";
import { HindsightIntegration } from "./hindsight-capture.ts";
import { procedureDiscovery } from "./learning/discovery.ts";
import type { Ledger } from "./ledger.ts";
import { NodeReplWorkerPool } from "./node-repl-worker.ts";
import { configureObsidianRead } from "./obsidian-read.ts";
import { PictureSettingsStore } from "./picture-settings.ts";
import { ownerFiles } from "./owner-reads.ts";
import { saveAppointment } from "./phone-appointments.ts";
import { bindPhoneCallTools } from "./phone-call-tools.ts";
import { phoneContactsTool } from "./phone-contacts.ts";
import { phoneTools } from "./phone-readings.ts";
import { findPhoneFilesTool, openPhoneFileTool } from "./phone-files.ts";
import { phoneTextsTool } from "./phone-texts.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
import type { ControlServiceOptions } from "./service.ts";
import { T3ThreadWatcher } from "./t3-thread-watcher.ts";
import { inBothLanes } from "./test-support.ts";
import { fakeMac } from "./desktop-fixture.ts";
import { skyDesktop } from "./sky-desktop.ts";
import { ComputerTurns } from "./use-computer.ts";
import { createCodingWorkerLane } from "./worker-lane.ts";

export const never = async () => {
  throw new Error("Nothing may be reached here");
};

/** What a daemon has with every setting, plugin and program in place. A call only notes itself. */
export async function everyTool(onCleanup: (cleanup: () => unknown) => void) {
  const directory = mkdtempSync(join(tmpdir(), "every-tool-"));
  onCleanup(() => rmSync(directory, { recursive: true, force: true }));
  const reached: string[] = [];
  const noted = (name: string, value?: unknown) => async () => {
    reached.push(name);
    return value as never;
  };
  /** The real definitions of these tools. A call only notes that it arrived. */
  const recorded = (tools: OperatorToolBinding["tools"] | undefined): OperatorToolBinding => ({
    tools: tools ?? [],
    invoke: async (name) => ({ kind: "result", value: reached.push(name) }),
  });

  const obsidian = await configureObsidianRead(directory, never, {
    pathsJson: '["Note.md"]',
    onInvalid: never,
  });
  const repl = new NodeReplWorkerPool({ binaryPath: "node_repl", spawnProcess: never as never });
  const options = (ledger: Ledger) => {
    ledger.plugins.upsertInstallation({
      plugin: "fixture",
      enabled: true,
      permissionTier: "full_access",
    });
    const workers = new BrainSubagentCoordinator({
      brain: makeFakeBrainFactory(never),
      store: ledger.subagents,
      stateStore: ledger.plugins,
      pool: {} as never,
      stateDirectory: directory,
      pluginsRoots: [],
      resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
    });
    const lane = createCodingWorkerLane({
      ledger,
      host: {
        binding: async () => ({
          canSend: true,
          projectId: "project",
          instanceId: "instance",
          model: "model",
          namespace: "namespace",
        }),
        launch: noted("launch", "thread"),
        async send(_thread, _text, _id, commit) {
          commit?.();
          reached.push("send");
        },
        read: async () => ({ status: "running", running: true }),
        interrupt: noted("interrupt"),
      } as CodingWorkerHost,
    });
    onCleanup(() => lane[Symbol.dispose]());
    void lane.start();
    const memory = new HindsightIntegration(
      {} as never,
      { database: ledger.database, captureDestination: () => null } as never,
    );
    const subscription = {
      id: "subscription",
      plugin: "fixture",
      server: "fixture",
      eventName: "chat",
      state: "active",
    };
    const access = { accessToken: never, fetch: never };
    return {
      codingWorkers: lane,
      ownerConnections: (current) => [
        recorded([
          ...Object.values(phoneTools),
          phoneTextsTool,
          phoneContactsTool,
          findPhoneFilesTool,
          openPhoneFileTool,
          watchVideoTool,
        ]),
        recorded(ownerFiles(current, ledger, directory).tools),
        recorded(connectedReads(workers, {} as never, current).tools),
      ],
      draftTransport: { channel: "Post", send: noted("draft") },
      obsidianRead: () => ({ bind: (current) => recorded(obsidian!.bind(current)?.tools) }),
      fastmailRead: fastmailRead(
        { accountId: "a", mailboxId: "b", apiUrl: "https://api.fastmail.com/jmap/api/" },
        access,
      ),
      googleCalendarRead: googleCalendarRead("team@group.calendar.google.com", never),
      googleDriveRead: {
        bind: (scope, current) =>
          googleDriveRead(scope, {
            ...access,
            selection: () => ({ accountId: "a".repeat(20), fileId: "b".repeat(20), revision: 1 }),
          }).bind(scope, current),
      },
      googleContactsRead: {
        bind: (_scope, current, prefix) =>
          googleContactsRead({ groupResourceName: "contactGroups/a1" }, access).bind(
            prefix!,
            current,
          ),
      },
      gmailLabelRead: {
        bind: (scope, current) =>
          gmailLabelRead(scope, {
            ...access,
            selection: () => ({ labelId: "Label_1", revision: 1 }),
          }).bind(scope, current),
      },
      procedureDiscovery: procedureDiscovery(directory),
      launchProblemReport: noted("check_memory_and_skills", {
        threadId: "check",
        link: "https://t3.example/threads/local/check",
      }),
      pointerInspector: { readThreadActivity: never },
      t3Watcher: new T3ThreadWatcher({
        inspector: {
          listThreads: noted("list_t3_threads", { threads: [] }),
          readThreadActivity: noted("watch_t3_thread"),
          listPendingQuestions: never,
          readPendingQuestion: never,
        },
      }),
      onePassword: { hasForegroundToolsConfigured: () => true } as never,
      hindsight: {
        bind: (input) => ({
          tools: memory.bind(input).tools,
          invoke: async (name) => {
            reached.push(name);
            return { kind: "unavailable", reason: "Fixture" };
          },
        }),
        spoke() {},
      },
      nodeRepl: inBothLanes({
        available: true,
        endTurn: async () => {},
        closeSession: async () => {},
        bind: (input: never) => recorded(repl.bind(input)?.tools),
      }) as never,
      brainSubagents: {
        bind: (input: never) => recorded(workers.bind(input).tools),
      } as never,
      connectorEvents: {
        isConfigured: () => true,
        snapshot: () => ({}),
        getSubscriptionSummary: () => subscription,
        subscribe: noted("subscribe"),
        updateSubscription: noted("updateSubscription"),
        unsubscribe: noted("unsubscribe"),
      } as never,
      apparition: { callReadOnlyTool: never, callTool: never } as never,
      voiceScenes: () => ({ phoneActive: () => true, control: noted("scene") }) as never,
      ownComputer: () => ({
        brain: makeFakeBrainFactory(() => "Nothing is open."),
        model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
        locale: "en",
        turns: new ComputerTurns(),
        open: () => (reached.push("computer"), skyDesktop(fakeMac().native)),
      }),
      showFiles: noted("files"),
      pictureSettings: new PictureSettingsStore(directory, ""),
      saveToPhone: noted("save"),
      phoneFiles: {
        bind: () => recorded([]),
        isThere: () => true,
        runsCommands: () => true,
        forCommands: () => ({ id: "00000000-0000-4000-8000-000000000000", name: "Phone" }),
        act: noted("command", { status: "ran", stdout: "finished 0\n1 0\n0 0\n\n0 0\n" }),
      } as never,
      phoneAppointments: {
        isThere: () => true,
        saveTool: () => saveAppointment,
        save: noted("appointment", { saved: true }),
        remove: noted("appointment", { removed: true }),
      } as never,
      lookAtPhoneScreen: () => noted("screen"),
      ownerWeb: () => recorded(createPublicWebVerifyBinding({ ownerResearch: true }).tools),
      phoneCallBinding: (sessionId) =>
        recorded(
          bindPhoneCallTools({
            sessionId,
            isPhoneCallSession: () => true,
            isCallActive: () => true,
            adapter: {} as never,
          }).tools,
        ),
    } satisfies ControlServiceOptions;
  };
  return { options, noted, reached };
}
