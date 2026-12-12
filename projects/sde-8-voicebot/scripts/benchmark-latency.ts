import {
  TranscriptAccumulator,
  formatRedactedDiagnostic,
  transcribeAudioChunks,
  type TranscriptionProvider,
} from "../src/d15-21.js";
import { approvedSyntheticAudio } from "../src/regression-fixtures.js";

const ITERATIONS = 300;
const WARMUP_ITERATIONS = 10;

const syntheticProvider: TranscriptionProvider = {
  async transcribe() {
    return [{
      id: "approved-fixture-result",
      text: "synthetic transcription",
      startMs: 0,
      endMs: 50,
      confidence: 0.99,
      isFinal: true,
    }];
  },
};

async function measureOne(): Promise<number> {
  const start = performance.now();
  const accumulator = new TranscriptAccumulator({
    expectedChunkIds: [approvedSyntheticAudio.id],
  });
  for await (const event of transcribeAudioChunks(
    [approvedSyntheticAudio],
    syntheticProvider,
    { sessionId: "benchmark-session" },
  )) {
    accumulator.add(event);
  }
  accumulator.finish();
  if (!accumulator.getTranscript()) {
    throw new Error("Synthetic benchmark completed without a transcript.");
  }
  return performance.now() - start;
}

for (let index = 0; index < WARMUP_ITERATIONS; index += 1) {
  await measureOne();
}

const measurements: number[] = [];
for (let index = 0; index < ITERATIONS; index += 1) {
  measurements.push(await measureOne());
}

measurements.sort((left, right) => left - right);
const percentile = (fraction: number): number =>
  measurements[Math.min(
    measurements.length - 1,
    Math.ceil(measurements.length * fraction) - 1,
  )] ?? 0;
const mean = measurements.reduce((total, value) => total + value, 0) / measurements.length;

console.log(formatRedactedDiagnostic({ phase: "completed" }));
console.log(JSON.stringify({
  fixture: "approved-synthetic-audio",
  iterations: ITERATIONS,
  provider: "deterministic-mock",
  latencyMs: {
    p50: Number(percentile(0.5).toFixed(3)),
    p95: Number(percentile(0.95).toFixed(3)),
    mean: Number(mean.toFixed(3)),
  },
}));
