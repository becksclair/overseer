/** Sample speaker output above the quiet line-noise floor (−40 dBFS). */
export function createSpeechPlaybackProbe(analyser: AnalyserNode): () => boolean {
  const samples = new Float32Array(analyser.fftSize);
  return () => {
    analyser.getFloatTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    return energy / samples.length > 0.01 ** 2;
  };
}
