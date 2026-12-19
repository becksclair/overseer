// Match a complete, explicit caller request only. Never inspect provider output or
// interpolate the caller's words into a readout. Mixed work requests stay ordinary.
const english = [
  /^(?:what|which) (?:(?:labeled|labelled|pinned|diagnostic|analysis|retained) (?:findings?|facts?|results?|notes?)|findings?|pins?) (?:did (?:we|you|i) (?:keep|save|pin|retain|confirm|find)|(?:are|were|is|was) (?:there|left|saved|kept|pinned|confirmed)|do (?:we|you) have)$/,
  /^what (?:was|is|s) (?:that|the|my|our) (?:pinned|saved|diagnostic) (?:finding|result)$/,
  /^what did (?:we|you|i) (?:find out|learn|keep|save|retain|pin|find|confirm) (?:in|from|during) (?:the |that |our )?(?:analysis|check|diagnostics|analysis mode|diagnostic check)$/,
  /^what (?:did (?:we|you|i) (?:just )?pin|(?:is|s|was) (?:still )?pinned|did (?:the |that )?(?:analysis|diagnostic check) (?:show|find|confirm))$/,
  /^(?:read(?: me)?(?: back)?|repeat|recap|summarize|summarise|list|recall|tell me|remind me of) (?:(?:my|our|the|those) )?(?:(?:pinned|saved|diagnostic|analysis|retained|confirmed) (?:findings?|facts?|results?|notes?)|pins|what (?:we|you|i) (?:pinned|kept|saved))$/,
];
const spanish = [
  /^(?:que|cual|cuales) (?:(?:hallazgos?|datos?|resultados?|notas?) (?:etiquetad|fijad|guardad|confirmad)[oa]s?|hallazgos?) (?:conservamos|guardamos|fijamos|quedan?|tenemos|se (?:guardaron|conservaron|fijaron))(?: fijados?)?$/,
  /^que (?:fijamos|quedo fijado|hemos fijado|(?:revelo|mostro) el analisis)$/,
  /^que (?:aprendimos|encontramos|confirmamos|guardamos|conservamos|fijamos) (?:del|en el|durante el) analisis$/,
  /^(?:lee|leeme|repite|repiteme|recuerdame|resume|resumeme|dime|enumera) (?:(?:mis|los|las|el|la) )?(?:(?:hallazgos?|datos?|resultados?|notas?) (?:(?:fijad|guardad|confirmad|etiquetad)[oa]s?|del analisis)|(?:que|lo que) (?:fijamos|guardamos|conservamos))$/,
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
