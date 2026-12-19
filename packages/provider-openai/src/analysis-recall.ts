// Match a complete, explicit caller request only. Never inspect provider output or
// interpolate the caller's words into a readout. Mixed work requests stay ordinary.
// Generic notes, saved results and even "what did we pin?" can refer to
// unrelated work. Require the diagnostic context or a pinned/labeled finding.
const english = [
  /^(?:what|which) (?:(?:labelled|labeled|pinned) findings?|(?:diagnostic|analysis) (?:findings?|facts?|results?|notes?)) (?:did (?:we|you|i) (?:keep|save|pin|retain|confirm|find)|(?:are|were|is|was) (?:there|left|saved|kept|pinned|confirmed)|do (?:we|you) have)$/,
  /^what (?:was|is|s) (?:that|the|my|our) (?:pinned finding|diagnostic finding|diagnostic result)$/,
  /^what did (?:we|you|i) (?:find out|learn|keep|save|retain|pin|find|confirm) (?:in|from|during) (?:the |that |our )?(?:analysis|diagnostics|analysis mode|diagnostic check)$/,
  /^what did (?:the |that )?(?:analysis|diagnostic check) (?:show|find|confirm)$/,
  /^(?:read(?: me)?(?: back)?|repeat|recap|summarize|summarise|list|recall|tell me|remind me of) (?:(?:my|our|the|those) )?(?:pinned findings?|(?:diagnostic|analysis) (?:findings?|facts?|results?|notes?))$/,
];
const spanish = [
  /^(?:que|cual|cuales) hallazgos? (?:etiquetados?|fijados?|del analisis) (?:conservamos|guardamos|fijamos|quedan?|tenemos|se (?:guardaron|conservaron|fijaron))$/,
  /^que hallazgos? (?:fijamos|quedan? fijados?|se fijaron|se fijo)$/,
  /^que (?:revelo|mostro) el analisis$/,
  /^que (?:aprendimos|encontramos|confirmamos|guardamos|conservamos|fijamos) (?:del|en el|durante el) analisis$/,
  /^(?:lee|leeme|repite|repiteme|recuerdame|resume|resumeme|dime|enumera) (?:(?:mis|los|las|el|la) )?(?:hallazgos? fijados?|(?:hallazgos?|datos?|resultados?|notas?) del analisis)$/,
];

export function requestsAnalysisRecall(input: string): boolean {
  const text = input
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^(?:kate|cate|marta) /, "")
    .replace(/^(?:please |por favor )?(?:could you |can you |would you |puedes |podrias )?/, "")
    .replace(/^(?:from the facts just handed to you |del analisis )/, "")
    .replace(
      / (?:please|por favor|again|otra vez|give (?:me )?only (?:its|their|the) labels? and facts?(?: no lookups)?|dame solo la etiqueta y el dato)$/,
      "",
    );
  return (
    english.some((pattern) => pattern.test(text)) || spanish.some((pattern) => pattern.test(text))
  );
}
