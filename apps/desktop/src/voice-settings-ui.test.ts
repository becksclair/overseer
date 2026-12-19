import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const desktopRoot = join(import.meta.dir, "..");
const androidRoot = join(import.meta.dir, "../../android");

describe("Voice settings UI", () => {
  test("labels the effort setting Operator effort and removes the driver selector", () => {
    const html = readFileSync(join(desktopRoot, "renderer.html"), "utf8");
    const androidMain = readFileSync(join(androidRoot, "src/main.ts"), "utf8");

    expect(html).toMatch(/>Operator effort <span class="api-term">operator\.options<\/span\s*>/);
    expect(html).not.toContain("Reasoning effort");
    expect(html).not.toContain("operator-driver-form");
    expect(html).not.toContain("Operator driver");
    expect(html).not.toContain("settings-driver");

    expect(androidMain).toContain('labelled("Operator effort", effort)');
    expect(androidMain).toContain("capabilities.brain");
  });

  test("does not expose internal default-settings revision numbers in the desktop header", () => {
    const source = readFileSync(join(desktopRoot, "src/desktop-app.ts"), "utf8");

    expect(source).not.toContain("`Revision ${defaultsRevision}`");
    expect(source).not.toContain("Saved · revision");
    expect(source).toContain("capabilities.brain");
    expect(source).not.toContain("operatorDriverForm");
  });

  test("offers persona voices in desktop and Android settings and only saves them when declared", () => {
    const html = readFileSync(join(desktopRoot, "renderer.html"), "utf8");
    const desktopSource = readFileSync(join(desktopRoot, "src/desktop-app.ts"), "utf8");
    const androidMain = readFileSync(join(androidRoot, "src/main.ts"), "utf8");

    const personaField = html.indexOf('id="settings-persona"');
    const voiceField = html.indexOf('id="settings-voice-field"');
    const voiceSelect = html.indexOf('id="settings-voice"');
    const modelField = html.indexOf('id="settings-model"');
    expect(personaField).toBeGreaterThan(-1);
    expect(voiceField).toBeGreaterThan(personaField);
    expect(voiceSelect).toBeGreaterThan(voiceField);
    expect(modelField).toBeGreaterThan(voiceSelect);
    expect(html).toMatch(/id="settings-voice-field"[^>]*hidden/);
    expect(html).toContain("realtime.voice");

    expect(desktopSource).toContain("settingsPersonas = capabilities.personas");
    expect(desktopSource).toContain("function syncVoiceOptions(");
    expect(desktopSource).toContain('personaSelect.addEventListener("change"');
    expect(desktopSource).toContain("voiceField.hidden");
    expect(desktopSource).toContain("voice: _drop");
    expect(desktopSource).toContain("speech_eagerness: _dropSpeechEagerness");
    expect(desktopSource).toContain("setActiveAssistantName(");
    expect(desktopSource).toContain("questionEyebrow.textContent = `${name} has a question`");
    expect(desktopSource).toContain("liveInterruptInstruction(identity?.persona.language)");
    expect(desktopSource).toContain("locale: identity?.persona.language");
    expect(desktopSource).toContain(
      "assistantNameForPersona(identity?.persona.id, identity?.persona.displayName)",
    );

    expect(androidMain).toContain('labelled("Voice", voiceSelect)');
    expect(androidMain).toContain("voiceField.hidden");
    expect(androidMain).toContain("voice: _drop");
    expect(androidMain).toContain("speech_eagerness: _dropSpeechEagerness");
    expect(androidMain).toContain(
      "setActiveAssistantName(next.persona.displayName, next.persona.id)",
    );
    expect(androidMain).toContain("liveInterruptInstruction(thread.identity?.persona.language)");
    expect(androidMain).toContain("locale: thread.identity?.persona.language");
    expect(androidMain).toContain("thread.identity?.persona.displayName");
  });

  test("offers Reply pacing backed by realtime.speech_eagerness on desktop and Android", () => {
    const html = readFileSync(join(desktopRoot, "renderer.html"), "utf8");
    const desktopSource = readFileSync(join(desktopRoot, "src/desktop-app.ts"), "utf8");
    const androidMain = readFileSync(join(androidRoot, "src/main.ts"), "utf8");

    expect(html).toContain('id="settings-speech-eagerness"');
    expect(html).toContain("realtime.speech_eagerness");
    expect(desktopSource).toContain("speechEagernessSelect");
    expect(desktopSource).toContain("capabilities.realtime.speech_eagerness");
    expect(desktopSource).toContain("speechEagernessSelect.value !== speechEagernessDefault");
    expect(desktopSource).toContain("selectedSpeechEagerness");
    expect(desktopSource).toContain("speechEagernessChanged");
    expect(androidMain).toContain('labelled("Reply pacing", speechEagerness)');
    expect(androidMain).toContain("capabilities.realtime.speech_eagerness");
    expect(androidMain).toContain(
      "speechEagerness.value !== capabilities.realtime.speech_eagerness.default",
    );
    expect(androidMain).toContain("selectedSpeechEagerness");
    expect(androidMain).toContain("speechEagernessChanged");
  });

  test("ChatTimeline exposes a live assistant-name setter", () => {
    const source = readFileSync(
      join(desktopRoot, "../../packages/ui/src/chat/timeline.tsx"),
      "utf8",
    );
    expect(source).toContain("setAssistantName(name: string)");
    expect(source).toContain("options={effectiveOptions}");
  });
});
