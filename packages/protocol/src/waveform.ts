export const WAVEFORM_SLICES = 320;

/** Loudness (RMS) of 320 equal slices, scaled so the loudest is 255. */
export function loudnessLevels(samples: Float32Array | Int16Array): number[] {
  const slices = Array.from({ length: WAVEFORM_SLICES }, (_, index) => {
    const from = Math.floor((index * samples.length) / WAVEFORM_SLICES);
    const to = Math.floor(((index + 1) * samples.length) / WAVEFORM_SLICES);
    let sum = 0;
    for (let at = from; at < to; at += 1) sum += samples[at]! ** 2;
    return Math.sqrt(sum / Math.max(1, to - from));
  });
  const loudest = Math.max(...slices) || 1;
  return slices.map((level) => Math.round((255 * level) / loudest));
}
