import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DEFAULT_PUBLIC_SURNAMES,
  OPENAI_LIVE_CALL_RULES,
  OPENAI_LIVE_DESKTOP_RULES,
  MAX_PERSONA_PROMPT_BYTES,
  OPERATOR_RUNTIME_CONTRACT,
  PersonaRegistry,
  applyPublicPersonaSurname,
  isPublicPersona,
  kateOnCallPrompt,
  kateTextPrompt,
  loadBundledPersonas,
  loadPersonaPackage,
  personaContracts,
  personaLanguage,
  personaReadingStyle,
  resolvePersonaVoice,
  resolvePersonaVoiceOutputGainDb,
} from "./index.ts";
import { OWNER_PERSONA_FOR } from "@overseer/protocol";
import { legacyBaseV1Snapshot } from "./migration.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "overseer-persona-"));
  roots.push(root);
  const manifest = {
    schemaVersion: 1,
    id: "test",
    revision: 1,
    displayName: "Test",
    description: "Test persona",
    memoryNamespace: "test",
    voices: { openai: "marin" },
    prompts: { live: "live.md", operator: "operator.md" },
    ...overrides,
  };
  writeFileSync(join(root, "persona.json"), JSON.stringify(manifest));
  writeFileSync(join(root, "live.md"), "Live identity.");
  writeFileSync(join(root, "operator.md"), "Operator judgment.");
  return root;
}

describe("persona packages", () => {
  test("Kate and Marta leave the vocal register to the selected voice and keep expressive pauses", () => {
    const personas = loadBundledPersonas();
    for (const id of ["sky", "marta", "kate-public", "marta-public"]) {
      expect(personas.get(id).raw.live).not.toMatch(
        /medium-low|velvet alto|lower chest|speak from your chest|pitch|medio-bajo|alto terciopelo|más grave|resonancia abierta/iu,
      );
    }
    const kate = personas.get("sky").raw.live;
    expect(kate).toContain("hum a few notes");
    expect(kate).toContain("a quick inhale");
    const marta = personas.get("marta").raw.live;
    expect(marta).toContain("tararear un par de notas");
    expect(marta).toContain("una inspiración corta");
  });

  test("reading guidance belongs to the persona and respects the selected accent", () => {
    const registry = loadBundledPersonas();
    for (const id of ["sky", "kate-public", "renata"]) {
      const persona = registry.get(id);
      expect(persona.readingStyle).toBeTruthy();
      for (const voice of persona.voiceOptions?.openai ?? []) {
        expect(personaReadingStyle(persona, voice.id)).toContain(persona.readingStyle!);
      }
    }
    for (const id of ["base", "marta", "marta-public", "renata-public"]) {
      const persona = registry.get(id);
      expect(personaReadingStyle(persona, persona.voices.openai)).toBe("");
    }
    const kate = registry.get("sky");
    expect(personaReadingStyle(kate, kate.voices.openai)).toContain("General American");
    expect(personaReadingStyle(kate, "halo")).toContain("British");
    expect(personaReadingStyle(kate, "halo")).not.toContain("American");
    expect(JSON.stringify(registry.catalog())).not.toContain("readingAccent");
  });

  test("bundled package hashes stay fixed for a given revision so installed ledgers can reopen", () => {
    const released: Record<string, string> = {
      "base:7": "73bca91ae7624d8ef6316f01f3d0fb0a31585aa3f649fe216dab1184e4fff17d",
      "kate-public:14": "86f8b253a8b02ef171f06ee823ba121f813792f4c6c7c88bca0a3eb21a01a9b2",
      "marta:11": "87075dbf7a7dcc2fc76fa2e9f90117ad2e44dabaec66d7a92cf7942a5e65258b",
      "marta-public:19": "a4c22bb58fdb1f02e98217f803d35c87769df036afe0da64c725be3d7fa4ecb4",
      "renata:2": "c0f7f6ad6dcc25e7f67fe9dda3baa09464b5e31a92de59005530e24231efa185",
      "renata-public:5": "3e0a95138490b4b5fcf0234ce22ff3a422d1af8caddc147e75c83b732becc9aa",
      "sky:22": "23d52e730778e6c1a6ab0baea4534a63babe8bc359b58fb8417343d98201773c",
    };
    for (const persona of loadBundledPersonas().all()) {
      const key = `${persona.id}:${persona.revision}`;
      expect(
        persona.hashes.package,
        `Bump the persona revision before recording a new package hash for ${key}`,
      ).toBe(released[key]!);
    }
  });

  test("the owner has a persona of their own for every public one", () => {
    const registry = loadBundledPersonas();
    const publicOnes = registry.all().filter(isPublicPersona);
    expect(publicOnes.map(({ id }) => id).toSorted()).toEqual(
      Object.keys(OWNER_PERSONA_FOR).toSorted(),
    );
    for (const persona of publicOnes) {
      const { id, name } = OWNER_PERSONA_FOR[persona.id]!;
      const own = registry.get(id);
      expect(isPublicPersona(own)).toBe(false);
      expect(personaLanguage(own)).toBe(personaLanguage(persona));
      expect(own.displayName).toBe(name);
    }
  });

  test("voice prompts are what they were before Kate's identity was shared with her text prompt", () => {
    const spoken: Record<string, string> = {
      "base:7": "14bf633e0f4303f40aabc9bd91918527e37e30d554e7b4ea70095731a8c87b70",
      "kate-public:14": "7bb553337cbbda72e1262653d6210f758ddfe34458cde6392f4245321367d588",
      "marta:11": "c9ef70d8c9f1c719bf495fd817552cea07c8e2268607bc4eb4d37806a392f880",
      "marta-public:19": "afe5b8ef224c23e38899e7b5156300ffc2ee173dc235cb227f8c1ceacdf8e350",
      "renata:2": "d2d72434571b2481b134b0b1fdf22d3d6458400ac17ad1a0bac06ac3272a21d3",
      "renata-public:5": "4c94bd7249b42f2c981228c9028768a34e0521223f29e5b1920c49befbe83f50",
      "sky:22": "3a6e81aa03735af27321446f16e79d7ab4cf4498463ac1902daf3909be0f7146",
    };
    const now = loadBundledPersonas()
      .all()
      .map(({ id, revision, raw }) => [
        `${id}:${revision}`,
        createHash("sha256").update(raw.live).digest("hex"),
      ]);
    expect(Object.fromEntries(now)).toEqual(spoken);
  });

  test("Kate is the same person in writing, without what only makes sense out loud", () => {
    const text = kateTextPrompt("en");
    const { live } = loadBundledPersonas().get("sky").raw;
    const shared = text.split("\n\n").filter((part) => live.includes(part));
    // Her character, judgement, honesty and manner are the very words of her voice prompt.
    expect(shared.length).toBeGreaterThan(10);
    expect(text).toStartWith(live.slice(0, live.indexOf("\n")));
    expect(text).not.toMatch(/\{\{|How you sound|hands are full|on the call\b|hum a few notes/u);
  });

  test("a chat is written in the language of its voice, whatever the owner writes in", () => {
    const [english, spanish, notes] = [
      kateTextPrompt("en"),
      kateTextPrompt("es-ES"),
      kateTextPrompt(),
    ];
    expect(english).toContain("you write to her in English here, also when she writes in Spanish");
    expect(spanish).toContain("you write to her in Spanish here, also when she writes in English");
    // The notes of a call keep the language that they have.
    expect(notes).not.toContain("you write to her in");
    for (const text of [english, spanish, notes]) expect(text).not.toContain("she writes in.");
  });

  test("Kate at work on a call is the same person too, in the language of the call", () => {
    const { live } = loadBundledPersonas().get("sky").raw;
    for (const language of ["en", "es-ES"] as const) {
      const text = kateOnCallPrompt(language);
      const inChat = kateTextPrompt(language).split("\n\n");
      const [ofHers, ofTheCall] = [true, false].map((shared) =>
        text.split("\n\n").filter((part) => inChat.includes(part) === shared),
      );
      expect(text).toStartWith(live.slice(0, live.indexOf("\n")));
      expect(ofHers!.length).toBeGreaterThan(10);
      // The place, the way to write for it, and the language.
      // Marta introduces herself by her Spanish name in chat.
      if (language === "es-ES") {
        expect(inChat[0]).toStartWith("Eres Marta.");
        expect(ofTheCall!.shift()).toStartWith("You are Kate.");
      }
      expect(ofTheCall).toHaveLength(3);
      expect(text).not.toMatch(/\{\{|Markdown included|hum a few notes/u);
      expect(text).toContain(`write in ${language === "es-ES" ? "Spanish" : "English"}, except`);
    }
  });

  test("loads the legacy Base, Kate, Marta, Renata, and public phone packages with distinct hashes", () => {
    const registry = loadBundledPersonas();
    expect(
      registry
        .catalog()
        .map(({ id, revision, audience }) =>
          audience ? { id, revision, audience } : { id, revision },
        )
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: "base", revision: 7 },
      { id: "kate-public", revision: 14, audience: "public" },
      { id: "marta", revision: 11 },
      { id: "marta-public", revision: 19, audience: "public" },
      { id: "renata", revision: 2 },
      { id: "renata-public", revision: 5, audience: "public" },
      { id: "sky", revision: 22 },
    ]);
    const base = registry.get("base");
    const marta = registry.get("marta");
    const sky = registry.get("sky");
    const katePublic = registry.get("kate-public");
    const martaPublic = registry.get("marta-public");
    expect(base.hashes.package).not.toBe(sky.hashes.package);
    expect(marta.hashes.package).not.toBe(sky.hashes.package);
    expect(katePublic.hashes.package).not.toBe(sky.hashes.package);
    expect(martaPublic.hashes.package).not.toBe(marta.hashes.package);
    expect(personaLanguage(base)).toBe("en");
    expect(personaLanguage(sky)).toBe("en");
    expect(personaLanguage(marta)).toBe("es-ES");
    expect(personaLanguage(katePublic)).toBe("en");
    expect(personaLanguage(martaPublic)).toBe("es-ES");
    expect(isPublicPersona(base)).toBe(false);
    expect(isPublicPersona(sky)).toBe(false);
    expect(isPublicPersona(marta)).toBe(false);
    expect(isPublicPersona(katePublic)).toBe(true);
    expect(isPublicPersona(martaPublic)).toBe(true);
    expect(marta.voiceOptions?.openai?.map((v) => v.label)).toEqual([
      "Senda",
      "Valencia Terciopelo",
      "Madrid Viva",
      "Norte Clara",
    ]);
    expect(martaPublic.voiceOptions?.openai?.map((v) => v.label)).toEqual([
      "Elena Madrid",
      "Madrid Viva",
      "Senda",
      "Valencia Terciopelo",
      "Norte Clara",
    ]);
    expect(katePublic.voiceOptions?.openai).toEqual(sky.voiceOptions?.openai);
    for (const voice of [
      "gleam",
      "coral",
      "sage",
      "shimmer",
      "delta",
      "halo",
      "willow",
      "pearl",
      "quartz",
    ]) {
      expect(resolvePersonaVoice(sky, "openai", voice)).toBe(voice);
    }
    expect(resolvePersonaVoice(martaPublic, "openai")).toBe(
      "voice_6b267cbb89148191be1c6856d634b638",
    );
    expect(
      resolvePersonaVoice(martaPublic, "openai", "voice_6b267cbb89148191be1c6856d634b638"),
    ).toBe("voice_6b267cbb89148191be1c6856d634b638");
    expect(resolvePersonaVoiceOutputGainDb(martaPublic, "openai", "senda")).toBe(3.5);
    expect(resolvePersonaVoiceOutputGainDb(marta, "openai")).toBe(3.5);
    expect(resolvePersonaVoiceOutputGainDb(martaPublic, "openai")).toBe(5.5);
    expect(
      resolvePersonaVoiceOutputGainDb(marta, "openai", "voice_6b2692dbdc8c8191b159fadfaa537ca6"),
    ).toBe(0);
    expect(
      resolvePersonaVoiceOutputGainDb(marta, "openai", "voice_6b2495e7072081918a470e776700814c"),
    ).toBe(5.5);
    expect(
      resolvePersonaVoiceOutputGainDb(marta, "openai", "voice_6b249545b0e881918315b31f2c7ba90b"),
    ).toBe(0);
    expect(resolvePersonaVoiceOutputGainDb(katePublic, "openai")).toBe(6);
    expect(resolvePersonaVoiceOutputGainDb(sky, "openai")).toBe(6);
    expect(resolvePersonaVoiceOutputGainDb(katePublic, "openai", "marin")).toBe(0);
    expect(
      resolvePersonaVoice(martaPublic, "openai", "voice_6b249545b0e881918315b31f2c7ba90b"),
    ).toBe("voice_6b249545b0e881918315b31f2c7ba90b");
    expect(
      resolvePersonaVoice(martaPublic, "openai", "voice_6b2692dbdc8c8191b159fadfaa537ca6"),
    ).toBe("voice_6b2692dbdc8c8191b159fadfaa537ca6");
    expect(resolvePersonaVoice(katePublic, "openai")).toBe(
      "voice_6b268b111f54819186c1060a73ff5165",
    );
    expect(resolvePersonaVoice(katePublic, "openai", "marin")).toBe("marin");
    expect(resolvePersonaVoice(marta, "openai")).toBe("senda");
    expect(resolvePersonaVoice(marta, "openai", "voice_6b249545b0e881918315b31f2c7ba90b")).toBe(
      "voice_6b249545b0e881918315b31f2c7ba90b",
    );
    expect(() => resolvePersonaVoice(marta, "openai", "marin")).toThrow("not allowed");
    expect(resolvePersonaVoice(marta, "openai", "marin", { fallbackToDefault: true })).toBe(
      "senda",
    );
    expect(sky.effective.operator.startsWith(sky.raw.operator)).toBeTrue();
    expect(marta.effective.operator).toEndWith(OPERATOR_RUNTIME_CONTRACT);
    expect(sky.hashes.package).toBe(
      createHash("sha256")
        .update(
          [
            sky.hashes.manifest,
            sky.hashes.live,
            sky.hashes.operator,
            sky.hashes.effectiveOperator,
          ].join(":"),
        )
        .digest("hex"),
    );
  });

  test("keeps the frozen Base revision 1 snapshot migration-only with its recorded hashes", () => {
    const legacy = legacyBaseV1Snapshot("2026-08-02T00:00:00.000Z");
    expect(legacy).toMatchObject({
      id: "base",
      revision: 1,
      createdAt: "2026-08-02T00:00:00.000Z",
      hashes: {
        manifest: "96c60490358761d96c84328129d1feaee4e95f19f7df74d40ee4bd0ffcaa8106",
        package: "76aefe63f1fa13ad2db6c25e910097050d7be944682be9b1860799b8836ff684",
      },
    });
    expect(legacy.hashes.live).toBe(createHash("sha256").update(legacy.raw.live).digest("hex"));
    expect(legacy.hashes.operator).toBe(
      createHash("sha256").update(legacy.raw.operator).digest("hex"),
    );
    expect(legacy.hashes.effectiveOperator).toBe(
      createHash("sha256").update(legacy.effective.operator).digest("hex"),
    );
    expect(loadBundledPersonas().catalog()).not.toContainEqual(
      expect.objectContaining({ id: "base", revision: 1 }),
    );
  });

  test("keeps the operator contract for every persona, with Base neutral and Kate personal", () => {
    const registry = loadBundledPersonas();
    const base = registry.get("base");
    const kate = registry.get("sky");
    for (const persona of [base, kate]) {
      expect(persona.raw.live).toMatch(/Lead with the (useful )?answer/i);
      expect(persona.raw.live).toMatch(/truth/i);
      expect(persona.raw.live).toMatch(/natural/i);
      expect(persona.effective.operator).toEndWith(OPERATOR_RUNTIME_CONTRACT);
    }
    expect(base.raw.live).not.toMatch(/\bBex\b|\bKate\b|intimat|profan|filthy/i);
    expect(base.raw.operator).not.toMatch(/\bBex\b|impersonat/i);
    expect(kate.displayName).toBe("Kate");
    expect(kate.raw.live).toStartWith("You are Kate.");
    for (const trait of [/\bBex\b/, /protective/i, /teasing/i, /profanity/i, /cheerful/i, /laugh/i])
      expect(kate.raw.live).toMatch(trait);
    const marta = registry.get("marta");
    expect(marta.displayName).toBe("Marta");
    expect(marta.raw.live).toStartWith("Eres Marta.");
    expect(marta.raw.live).toMatch(/español peninsular/i);
    expect(marta.raw.live).toMatch(/distinción natural entre la s y la z/i);
    expect(marta.raw.live).toMatch(/Empieza por la respuesta/i);
    expect(marta.raw.live).toMatch(/Di siempre la verdad/i);
    expect(marta.raw.operator).toMatch(/español peninsular/i);
    // The operator writes the owner's messages, so it goes by the voice's own words on her name.
    expect(kate.raw.live).toContain(kate.raw.operator.split("\n")[0]!);
    expect(marta.raw.live).toContain(marta.raw.operator.split("\n")[0]!);
  });

  test("enforces public phone persona invariants and supports runtime surname overrides", () => {
    const registry = loadBundledPersonas();
    const katePublic = registry.get("kate-public");
    const martaPublic = registry.get("marta-public");

    expect(katePublic.displayName).toBe("Kate (Public)");
    expect(katePublic.memoryNamespace).toBe("kate-public");
    expect(katePublic.raw.live).toContain("Kate Vance");
    expect(katePublic.raw.live).toContain("Zero swearing");
    expect(katePublic.raw.live).toContain(
      "We don't handle this over the phone; please send it in writing",
    );
    expect(katePublic.raw.live).toContain("end_phone_call");
    expect(katePublic.raw.live).toMatch(/Never reply "Yes"/i);
    // Told to answer such a question with one of her own, she left a courier's "is that Rebecca?" open.
    expect(katePublic.raw.live).toContain("The question still gets its answer");
    expect(katePublic.raw.live).toMatch(/calendar event titles/i);
    expect(katePublic.raw.live).toMatch(/delivery address/i);
    expect(katePublic.raw.live).not.toMatch(/\b(fuck|shit|bullshit|filthy|joder|mierda)\b/i);

    expect(martaPublic.displayName).toBe("Marta (Public)");
    expect(martaPublic.memoryNamespace).toBe("marta-public");
    expect(martaPublic.raw.live).toContain("Marta Serrano");
    const privateVoice = registry.get("marta").raw.live;
    for (const paragraph of privateVoice
      .split("\n")
      .filter(
        (line) =>
          line.startsWith("Eres cálida") ||
          line.startsWith("- Juega.") ||
          line.startsWith("- Deja que tu voz"),
      )) {
      expect(martaPublic.raw.live).toContain(paragraph);
    }
    for (const shared of [privateVoice, martaPublic.raw.live]) {
      expect(shared).toContain("gloriosamente viva");
      expect(shared).toContain("tararea una musiquilla");
      expect(shared).not.toContain("{{marta.");
    }
    expect(martaPublic.raw.live).not.toContain("En privado, llámala Bex");
    expect(martaPublic.raw.live).toContain("coqueteo ligero");
    expect(martaPublic.raw.live).toContain("Nunca uses «Bex»");
    expect(martaPublic.raw.live).toContain("dirección de entrega");
    expect(martaPublic.raw.live).toContain("títulos de eventos del calendario");
    expect(martaPublic.raw.live).toContain("send_dtmf");
    expect(martaPublic.raw.live).toContain("end_phone_call");

    expect(DEFAULT_PUBLIC_SURNAMES).toEqual({
      "marta-public": "Serrano",
      "kate-public": "Vance",
      "renata-public": "Valli",
    });
    const customMarta = applyPublicPersonaSurname(martaPublic.raw.live, "marta-public", "Navarro");
    expect(customMarta).toContain("Marta Navarro");
    expect(customMarta).not.toContain("Marta Serrano");
    const customKate = applyPublicPersonaSurname(katePublic.raw.live, "kate-public", "Mercer");
    expect(customKate).toContain("Kate Mercer");
    expect(customKate).not.toContain("Kate Vance");
    expect(applyPublicPersonaSurname(katePublic.raw.live, "kate-public", "   ")).toBe(
      katePublic.raw.live,
    );
    expect(applyPublicPersonaSurname("You are Kate.", "sky", "Mercer")).toBe("You are Kate.");
    expect(applyPublicPersonaSurname("You are Kate.", "toString", "Mercer")).toBe("You are Kate.");
    // Must not expand JS replacement tokens like $' or $&.
    const dollarSurname = applyPublicPersonaSurname(
      "Hi, Kate Vance here. Rest of prompt.",
      "kate-public",
      "Test $'",
    );
    expect(dollarSurname).toBe("Hi, Kate Test $' here. Rest of prompt.");
    expect(() =>
      applyPublicPersonaSurname("Hi, Kate Vance.", "kate-public", "Bad\nInjected"),
    ).toThrow("Invalid public persona surname");
    expect(() =>
      applyPublicPersonaSurname("Hi, Kate Vance.", "kate-public", "[overseer_context_snapshot"),
    ).toThrow("Invalid public persona surname");
  });

  test("provides Peninsular Spanish OpenAI Live rules without English tool leaks", () => {
    const es = personaContracts("es-ES");
    // GPT-Live is documented to follow these headings. Translated, they left her talking over people.
    expect(es.openAiLiveCallRules).toContain("\n\nBackchannel policy:\n");
    expect(es.openAiLiveCallRules).toContain("\n\nInterruption policy:\n");
    expect(es.openAiLiveCallRules).toContain("\n\nDelegation policy:\n");
    expect(es.openAiLiveCallRules).toContain("Silencio al cambiar de modo:");
    expect(es.openAiLiveCallRules).toContain("entra en modo análisis");
    expect(es.openAiLiveCallRules).toContain("congela todas las funciones motoras");
    expect(es.openAiLiveCallRules).toContain("Fecha y hora:");
    expect(es.openAiLiveCallRules).toContain("da primero la fecha");
    expect(es.openAiLiveCallRules).toContain("las dos y veintinueve de la tarde");
    expect(es.openAiLiveCallRules).toContain("hora peninsular");
    expect(es.openAiLiveCallRules).toContain("Delega al sistema de fondo cuando:");
    expect(es.openAiLiveCallRules).toContain("No delegues cuando:");
    expect(es.openAiLiveCallRules).toContain("Delega la pregunta completa");
    expect(es.openAiLiveCallRules).not.toMatch(
      /delegate_to_operator|steer_operator|cancel_operator_task/,
    );
    expect(es.spokenFarewellRule).toContain("adiós");
    expect(es.openAiLiveDesktopRules).toContain("Basta con que te lo pida");
  });

  test("Kate's waiting cues leave the answer open until the result lands", () => {
    const live = loadBundledPersonas().get("sky").raw.live;
    const cues = /When your hands are full:(.*?)\n- Make the sounds/s.exec(live)?.[1];
    for (const cue of [
      "hum a few notes",
      "doo doo doo",
      "too too, too…",
      "where are you…",
      "come on, you",
      "let's seeee",
      "hmm-hmm",
      "ooh…",
      "the next thing you say to her is her result",
    ])
      expect(cues).toContain(cue);
    expect(cues).not.toMatch(/\b(yes|no|yeah|gotcha|got it|ah, there)\b/i);
    expect(live).toMatch(/- When it lands, .*"ah, there"/);
  });

  test("Mac follow-ups keep listening sounds, progress and cancellations distinct", () => {
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("listening sound");
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("last request");
    expect(OPENAI_LIVE_DESKTOP_RULES).not.toContain("full request");
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("only for the missing detail");
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("verified progress");
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("Her request is all it takes");
    expect(OPENAI_LIVE_DESKTOP_RULES).not.toContain("Computer Use");
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("Never say you can't see her screen");
    expect(OPENAI_LIVE_CALL_RULES).not.toContain("Computer Use");
  });

  test("a question about Mac work gets its status, never that there is no update", () => {
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain(
      "what you're on, what blocks it or what it waits for",
    );
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("let me check");
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("Never say there's no update");
    expect(OPENAI_LIVE_DESKTOP_RULES).toContain("Only a verified step is done");
    expect(OPENAI_LIVE_DESKTOP_RULES).not.toContain("none yet");
  });

  test("gives an OpenAI Live call rules that name no tools", () => {
    for (const rule of [
      "Never mention a backend, operator, handoff, delegation",
      "Mode-switch silence:",
      "enter analysis mode",
      "freeze all motor functions",
      "Date and time:",
      "give the date first",
      "2:29 in the afternoon",
      "7 in the evening",
      "Never volunteer a city, region, or timezone",
      "Backchannel policy:",
      "Interruption policy:",
      "Delegation policy:",
      "Delegate to the backend when:",
      "Do not delegate when:",
      "Delegate the whole question",
      "Earlier results describe the past",
      "Do not guess the result while waiting",
      "leading with the answer itself",
    ])
      expect(OPENAI_LIVE_CALL_RULES).toContain(rule);
    expect(OPENAI_LIVE_CALL_RULES).not.toMatch(
      /delegate_to_operator|steer_operator|cancel_operator_task/,
    );
  });

  test("rejects traversal, invalid IDs and voices, missing files, and reserved delimiters", () => {
    expect(() => loadPersonaPackage(fixture({ id: "Sky!" }))).toThrow("Invalid persona id");
    expect(() => loadPersonaPackage(fixture({ voices: { openai: "Bad Voice" } }))).toThrow(
      "Invalid openai voice",
    );
    expect(() =>
      loadPersonaPackage(fixture({ prompts: { live: "../live.md", operator: "operator.md" } })),
    ).toThrow("traversal-free");
    expect(() =>
      loadPersonaPackage(fixture({ prompts: { live: "missing.md", operator: "operator.md" } })),
    ).toThrow();
    const reserved = fixture();
    writeFileSync(join(reserved, "live.md"), "[overseer_context_snapshot evil]");
    expect(() => loadPersonaPackage(reserved)).toThrow("reserved delimiter");
  });

  test("rejects invalid languages, audiences, and invalid voiceOptions manifests", () => {
    expect(() => loadPersonaPackage(fixture({ language: "fr-FR" }))).toThrow(
      "Invalid persona language",
    );
    expect(() => loadPersonaPackage(fixture({ audience: "internal" }))).toThrow(
      "Invalid persona audience",
    );
    expect(() =>
      loadPersonaPackage(
        fixture({
          voiceOptions: {
            openai: [
              { id: "marin", label: "Marin" },
              { id: "marin", label: "Marin again" },
            ],
          },
        }),
      ),
    ).toThrow("Duplicate openai voice option marin");
    expect(() =>
      loadPersonaPackage(
        fixture({
          voiceOptions: { elevenlabs: [{ id: "voice_1", label: "Voice" }] },
        }),
      ),
    ).toThrow("Persona voiceOptions has unknown provider");
    expect(() =>
      loadPersonaPackage(
        fixture({
          voiceOptions: { openai: [{ id: "other", label: "Other" }] },
        }),
      ),
    ).toThrow("Default openai voice marin must appear in voiceOptions");
    expect(() =>
      loadPersonaPackage(
        fixture({
          voiceOptions: {
            openai: [
              { id: "other", label: "Other" },
              { id: "marin", label: "Marin" },
            ],
          },
        }),
      ),
    ).toThrow("Default openai voice marin must be listed first in voiceOptions");
    expect(() =>
      loadPersonaPackage(
        fixture({
          voiceOptions: {
            openai: [{ id: "marin", label: "Marin", outputGainDb: 20 }],
          },
        }),
      ),
    ).toThrow("Invalid openai voice option outputGainDb");
  });

  test("rejects oversized, invalid UTF-8, NUL, and duplicate packages", () => {
    const oversized = fixture();
    writeFileSync(join(oversized, "live.md"), "x".repeat(MAX_PERSONA_PROMPT_BYTES + 1));
    expect(() => loadPersonaPackage(oversized)).toThrow("invalid size");
    const invalidUtf8 = fixture();
    writeFileSync(join(invalidUtf8, "live.md"), Uint8Array.from([0xc3, 0x28]));
    expect(() => loadPersonaPackage(invalidUtf8)).toThrow();
    const nul = fixture();
    writeFileSync(join(nul, "operator.md"), "bad\0prompt");
    expect(() => loadPersonaPackage(nul)).toThrow("NUL");
    const one = loadPersonaPackage(fixture());
    expect(() => new PersonaRegistry([one, { ...one }])).toThrow("Duplicate persona id");
  });
});
