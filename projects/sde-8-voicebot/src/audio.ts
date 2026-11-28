export interface PcmAudioChunk {
  readonly id: string;
  readonly startMs: number;
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly samples: Float32Array;
}

export interface PreparedAudioChunk extends PcmAudioChunk {
  readonly sampleRateHz: 16_000;
  readonly channels: 1;
}

export class AudioPreprocessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioPreprocessingError";
  }
}

const TARGET_SAMPLE_RATE_HZ = 16_000;
const TARGET_PEAK = 0.95;

export function preprocessAudioChunk(chunk: PcmAudioChunk): PreparedAudioChunk {
  if (!chunk.id.trim() || chunk.id.length > 128) {
    throw new AudioPreprocessingError("Audio chunk id must contain 1–128 characters.");
  }
  if (!Number.isSafeInteger(chunk.startMs) || chunk.startMs < 0) {
    throw new AudioPreprocessingError("Audio chunk startMs must be a non-negative safe integer.");
  }
  if (!Number.isSafeInteger(chunk.sampleRateHz) || chunk.sampleRateHz < 1_000 || chunk.sampleRateHz > 192_000) {
    throw new AudioPreprocessingError("Audio sample rate must be between 1,000 and 192,000 Hz.");
  }
  if (!Number.isSafeInteger(chunk.channels) || chunk.channels < 1 || chunk.channels > 8) {
    throw new AudioPreprocessingError("Audio must contain between 1 and 8 channels.");
  }
  if (chunk.samples.length === 0 || chunk.samples.length % chunk.channels !== 0) {
    throw new AudioPreprocessingError("Audio samples must be non-empty and evenly interleaved by channel.");
  }
  if (chunk.samples.some((sample) => !Number.isFinite(sample))) {
    throw new AudioPreprocessingError("Audio samples must all be finite numbers.");
  }

  const frameCount = chunk.samples.length / chunk.channels;
  const mono = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < chunk.channels; channel += 1) {
      sum += chunk.samples[frame * chunk.channels + channel] ?? 0;
    }
    mono[frame] = sum / chunk.channels;
  }

  const resampled = resampleLinear(mono, chunk.sampleRateHz, TARGET_SAMPLE_RATE_HZ);
  let peak = 0;
  for (const sample of resampled) peak = Math.max(peak, Math.abs(sample));
  if (peak > 0) {
    const gain = TARGET_PEAK / peak;
    for (let index = 0; index < resampled.length; index += 1) {
      resampled[index] = Math.max(-1, Math.min(1, (resampled[index] ?? 0) * gain));
    }
  }

  return {
    id: chunk.id,
    startMs: chunk.startMs,
    sampleRateHz: TARGET_SAMPLE_RATE_HZ,
    channels: 1,
    samples: resampled,
  };
}

function resampleLinear(samples: Float32Array, sourceRateHz: number, targetRateHz: number): Float32Array {
  if (sourceRateHz === targetRateHz) return samples.slice();

  const sourceLength = samples.length;
  const targetLength = Math.max(1, Math.round((sourceLength * targetRateHz) / sourceRateHz));
  const output = new Float32Array(targetLength);
  const scale = sourceRateHz / targetRateHz;

  for (let index = 0; index < targetLength; index += 1) {
    const sourcePosition = index * scale;
    const leftIndex = Math.min(Math.floor(sourcePosition), sourceLength - 1);
    const rightIndex = Math.min(leftIndex + 1, sourceLength - 1);
    const fraction = sourcePosition - leftIndex;
    const left = samples[leftIndex] ?? 0;
    const right = samples[rightIndex] ?? left;
    output[index] = left + (right - left) * fraction;
  }
  return output;
}
