export function pcm16Base64(input: Float32Array, inputRate: number): string {
  const ratio = inputRate / 16_000;
  const length = Math.floor(input.length / ratio);
  const bytes = new Uint8Array(length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < length; index += 1) {
    const start = Math.floor(index * ratio);
    const end = Math.max(start + 1, Math.floor((index + 1) * ratio));
    let sum = 0;
    for (let source = start; source < end && source < input.length; source += 1)
      sum += input[source]!;
    const sample = Math.max(-1, Math.min(1, sum / (end - start)));
    view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function decodePcm16(data: string): Float32Array {
  const binary = atob(data);
  const output = new Float32Array(Math.floor(binary.length / 2));
  for (let index = 0; index < output.length; index += 1) {
    const low = binary.charCodeAt(index * 2);
    const high = binary.charCodeAt(index * 2 + 1);
    const signed = (((high << 8) | low) << 16) >> 16;
    output[index] = signed / (signed < 0 ? 0x8000 : 0x7fff);
  }
  return output;
}
