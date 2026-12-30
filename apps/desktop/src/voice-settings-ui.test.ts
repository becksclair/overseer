import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const desktopRoot = join(import.meta.dir, "..");
const androidRoot = join(import.meta.dir, "../../android");

const defaultsStore = (source: string) => {
  const start = source.indexOf("createVoiceDefaults({");
  return source.slice(start, source.indexOf("\n});", start));
};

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
  });

  test("does not expose internal default-settings revision numbers in the desktop header", () => {
    const source = readFileSync(join(desktopRoot, "src/desktop-app.ts"), "utf8");

    expect(source).not.toContain("`Revision ${defaultsRevision}`");
    expect(source).not.toContain("Saved · revision");
    expect(source).not.toContain("operatorDriverForm");
  });

  test("saves each default as it is picked, without a Save button or a new session", () => {
    const html = readFileSync(join(desktopRoot, "renderer.html"), "utf8");
    const desktopSource = readFileSync(join(desktopRoot, "src/desktop-app.ts"), "utf8");
    const androidMain = readFileSync(join(androidRoot, "src/main.ts"), "utf8");

    expect(html).not.toContain("save-defaults");
    for (const source of [html, desktopSource, androidMain])
      expect(source).not.toMatch(/Save defaults/i);

    for (const source of [desktopSource, androidMain]) {
      expect(source).toContain("bindVoiceDefaults({");
      expect(defaultsStore(source)).toContain("onSaved()");
      expect(defaultsStore(source)).not.toMatch(
        /createNewSessionSelection|disconnect|forget\(|clearTimeline|clearChat|selectedSessionId/,
      );
    }
  });

  test("gives the mobile default controls the same ids as desktop", () => {
    const html = readFileSync(join(desktopRoot, "renderer.html"), "utf8");
    const androidMain = readFileSync(join(androidRoot, "src/main.ts"), "utf8");
    for (const id of ["persona", "voice", "speech-eagerness", "model", "brain-model", "effort"]) {
      expect(html).toContain(`<select id="settings-${id}">`);
      expect(androidMain).toContain(`settingsSelect("settings-${id}")`);
    }
  });

  test("offers persona voices in desktop and Android settings", () => {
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
    expect(desktopSource).toContain("setActiveAssistantName(");
    expect(desktopSource).toContain(
      "questionEyebrow.textContent = cardTexts(ownCards.language()).asksYou(name)",
    );
    expect(desktopSource).toContain(
      "liveInterruptInstruction(personaSummaryLanguage(identity?.persona))",
    );

    expect(androidMain).toContain('labelled("Voice", voiceSelect)');
    expect(androidMain).toContain(
      "setActiveAssistantName(next.persona.displayName, next.persona.id)",
    );
    expect(androidMain).toContain(
      "liveInterruptInstruction(personaSummaryLanguage(thread.identity?.persona))",
    );
  });

  test("offers Reply pacing backed by realtime.speech_eagerness on desktop and Android", () => {
    const html = readFileSync(join(desktopRoot, "renderer.html"), "utf8");
    const androidMain = readFileSync(join(androidRoot, "src/main.ts"), "utf8");

    expect(html).toContain('id="settings-speech-eagerness"');
    expect(html).toContain("realtime.speech_eagerness");
    expect(androidMain).toContain('labelled("Reply pacing", speechEagerness)');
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
