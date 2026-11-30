import type { PcmAudioChunk } from "./d15-21.js";

const tone = [0, 0.07, 0.1, 0.07, 0, -0.07, -0.1, -0.07] as const;

export const approvedSyntheticAudio: PcmAudioChunk = {
  id: "approved-synthetic-audio",
  startMs: 0,
  sampleRateHz: 8_000,
  channels: 1,
  samples: Float32Array.from(
    { length: 800 },
    (_value, index) => tone[index % tone.length] ?? 0,
  ),
};

export function createLongSessionChunks(count: number): PcmAudioChunk[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > 10_000) {
    throw new RangeError("Synthetic chunk count must be between 1 and 10,000.");
  }
  return Array.from({ length: count }, (_value, index) => ({
    id: `synthetic-chunk-${index}`,
    startMs: index * 1_000,
    sampleRateHz: 16_000,
    channels: 1,
    samples: Float32Array.from({ length: 1_600 }, (_sample, sampleIndex) =>
      tone[sampleIndex % tone.length] ?? 0),
  }));
}
