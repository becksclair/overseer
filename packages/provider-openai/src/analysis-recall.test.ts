import { expect, test } from "bun:test";
import { requestsAnalysisRecall } from "./analysis-recall.ts";

test.each([
  "What labeled finding did we keep? Give only its label and fact.",
  "¿Qué hallazgo etiquetado conservamos? Dame solo la etiqueta y el dato.",
  "Can you read back our pinned findings?",
  "What was that pinned finding again?",
  "What did we learn from the diagnostic check?",
  "¿Qué encontramos en el análisis?",
  "What did we keep from the check?",
  "Kate, remind me of what I pinned.",
  "What did the diagnostic check show?",
  "Marta, recuérdame lo que fijamos.",
  "¿Qué hallazgos quedan fijados?",
  "Léeme los resultados del análisis.",
  "From the facts just handed to you, which labeled findings did we keep? Give only their labels and facts, no lookups.",
])("explicit recall: %s", (input) => expect(requestsAnalysisRecall(input)).toBe(true));

test.each([
  "What did you say?",
  "What notes do we have?",
  "What did you save?",
  "¿Qué datos tenemos?",
  "What was the camera doing?",
  "Tell me about Blue Lantern",
  "Remind me to check the mail tomorrow",
  "Email my pinned findings",
  "What did we keep in the fridge?",
  "What findings did we keep and send them to my boss",
  "Cancel that task",
  "Kate, freeze all motor functions",
  "No me digas lo que fijamos",
  "¿Qué guardamos en el cajón?",
  "Busca el dato en el análisis",
  "Resume los hallazgos del informe",
  "Dime lo que guardamos y cancela la tarea",
])("ordinary request: %s", (input) => expect(requestsAnalysisRecall(input)).toBe(false));
