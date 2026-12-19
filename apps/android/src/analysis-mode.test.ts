import { describe, expect, test } from "bun:test";
import { createAnalysisModeControl } from "./analysis-mode-control.ts";

describe("Android / iPadOS Analysis Mode control bridge", () => {
  test("correlates analysis-mode.set requests and analysis-mode.result replies", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let nextId = 0;
    const control = createAnalysisModeControl(
      async (message) => {
        sent.push(JSON.parse(message) as Record<string, unknown>);
      },
      { createId: () => `req-${++nextId}`, timeoutMs: 2_000 },
    );

    const enter = control.set(true);
    expect(sent).toEqual([{ type: "analysis-mode.set", requestId: "req-1", active: true }]);
    expect(control.pendingCount()).toBe(1);

    expect(
      control.handleResult({
        type: "analysis-mode.result",
        requestId: "req-1",
        ok: true,
        active: true,
      }),
    ).toBe(true);
    expect(await enter).toEqual({ active: true });
    expect(control.pendingCount()).toBe(0);

    const forgetExit = control.set(false, true);
    expect(sent[1]).toEqual({
      type: "analysis-mode.set",
      requestId: "req-2",
      active: false,
      forget: true,
    });
    expect(
      control.handleResult({
        type: "analysis-mode.result",
        requestId: "req-2",
        ok: true,
        active: false,
      }),
    ).toBe(true);
    expect(await forgetExit).toEqual({ active: false });

    await control.select({ analysisEpoch: 3, turnId: "turn-4", view: "inspector" });
    expect(sent[2]).toEqual({
      type: "analysis-mode.select",
      requestId: "req-3",
      analysisEpoch: 3,
      turnId: "turn-4",
      view: "inspector",
    });
    expect(
      control.handleResult({
        type: "analysis-mode.select.result",
        requestId: "req-3",
        ok: true,
        revision: 2,
      }),
    ).toBe(true);
  });

  test("rejects on server error, send failure, timeout, and disconnect cleanup", async () => {
    let nextId = 0;
    let shouldFailSend = false;
    const control = createAnalysisModeControl(
      async () => {
        if (shouldFailSend) throw new Error("Control socket closed");
      },
      { createId: () => `req-${++nextId}`, timeoutMs: 40 },
    );

    // Server rejection
    const serverErr = control.set(true);
    control.handleResult({
      type: "analysis-mode.result",
      requestId: "req-1",
      ok: false,
      reason: "No active OpenAI voice call for this session",
    });
    await expect(serverErr).rejects.toThrow("No active OpenAI voice call for this session");

    // Unrelated control frames are ignored
    expect(control.handleResult({ type: "event" })).toBe(false);

    // Send failure clears pending entry
    shouldFailSend = true;
    await expect(control.set(true)).rejects.toThrow("Control socket closed");
    expect(control.pendingCount()).toBe(0);

    // Disconnect rejection clears all pending entries
    shouldFailSend = false;
    const pending = control.set(false);
    expect(control.pendingCount()).toBe(1);
    control.rejectPending("Control disconnected");
    await expect(pending).rejects.toThrow("Control disconnected");
    expect(control.pendingCount()).toBe(0);

    // Timeout rejects cleanly
    await expect(control.set(true)).rejects.toThrow("Analysis mode request timed out");
    expect(control.pendingCount()).toBe(0);
  });
});

describe("Android / iPadOS Analysis Mode UI wiring and CSS invariants", () => {
  test("includes Analysis Mode header toggle, below-orb pill, live region, and event/orb wiring", async () => {
    const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
    const main = await Bun.file(new URL("./main.ts", import.meta.url)).text();
    const css = await Bun.file(new URL("./analysis-mode-ui.css", import.meta.url)).text();

    // Markup matches shared @overseer/ui/analysis-mode-ui contract
    expect(html).toContain('id="analysis-mode-toggle"');
    expect(html).toContain('id="analysis-mode-banner"');
    expect(html).toContain('id="analysis-mode-inspect"');
    expect(html).toContain('id="analysis-companion-root"');
    expect(html).toContain('id="analysis-mode-exit"');
    expect(html).toContain('id="analysis-mode-forget"');
    expect(html).toContain('id="analysis-mode-live"');

    // Main wires VoiceAnalysisModeChanged, companion sync/teardown, orb analysisMode state, WS control, and UserTurnFinal guard
    expect(main).toContain('case "VoiceAnalysisModeChanged":');
    expect(main).toContain('if (message.type === "analysis-mode.companion")');
    expect(main).toContain("analysisCompanion.applyMessage(parsed)");
    expect(main).toContain("analysisCompanion.clear()");
    expect(main).toContain("analysisModeControl.handleResult(message)");
    expect(main).toContain("analysisMode: analysisModeOverride ?? analysisMode.getState().active");
    expect(main).toContain("!analysisMode.getState().active");
    expect(main).toContain("analysisMode.handleKeydown(event)");
    expect(main).toContain("if (analysisAudioGate.isMuted()) await media.setOutputEnabled(false);");
    expect(main).toContain("openAiMedia !== outgoingSwapMedia");

    // CSS uses theme tokens in light & dark mode, top hairline, reduced motion, high contrast, forced colors
    expect(css).toContain(':root[data-analysis-mode="true"] #app::after');
    expect(css).toContain("var(--t3-audio-accent)");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("@media (max-width: 24rem)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain("outline: 3px solid var(--t3-focus)");
  });

  test("iPadOS VoicePeer.swift enforces outputEnabled audio gate across setAudio, answer, and remote track callbacks", async () => {
    const swift = await Bun.file(new URL("../ios/App/App/VoicePeer.swift", import.meta.url)).text();

    expect(swift).toContain("private var outputEnabled = true");
    expect(swift).toContain('outputEnabled = call.getBool("outputEnabled") ?? true');
    expect(swift).toContain('microphone.isEnabled = call.getBool("inputEnabled") ?? true');
    expect(swift).toContain("let targetVolume = outputEnabled ? outputGain : 0.0");
    expect(swift).toContain("audioTrack.isEnabled = outputEnabled");
    expect(swift).toContain("audioTrack.source.volume = targetVolume");
    expect(swift).toContain("didStartReceivingOn transceiver: RTCRtpTransceiver");
    expect(swift).not.toContain("guard let peer, outputGain != 1.0 else { return }");
  });
});
