// File formats the operator recognizes. Never accept arbitrary dotted hosts or paths.
export const fileSuffix =
  /\.(?:png|jpe?g|gif|webp|svg|pdf|txt|csv|docx?|xlsx?|pptx?|md|rtf|excalidraw|drawio|swift|jsx?|tsx?|cpp|h|c|rb|go|kt)$/iu;
