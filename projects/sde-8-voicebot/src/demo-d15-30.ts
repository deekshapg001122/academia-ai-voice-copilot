import {
  TranscriptAccumulator,
  formatRedactedDiagnostic,
  transcribeAudioChunks,
  type TranscriptionProvider,
} from "./d15-21.js";
import { approvedSyntheticAudio } from "./regression-fixtures.js";

const provider: TranscriptionProvider = {
  async transcribe() {
    return [{
      id: "demo-result",
      text: "Synthetic voice pipeline demo complete.",
      startMs: 0,
      endMs: 80,
      confidence: 0.99,
      isFinal: true,
    }];
  },
};

const startedAt = performance.now();
const accumulator = new TranscriptAccumulator({
  sessionId: "final-demo",
  expectedChunkIds: [approvedSyntheticAudio.id],
});
for await (const event of transcribeAudioChunks(
  [approvedSyntheticAudio],
  provider,
  { sessionId: "final-demo" },
)) {
  accumulator.add(event);
}
accumulator.finish();

console.log(formatRedactedDiagnostic({
  phase: "completed",
  elapsedMs: performance.now() - startedAt,
}));
console.log(`Demo transcript: ${accumulator.getTranscript()}`);
console.log(`Aggregate confidence: ${accumulator.getAggregateConfidence()}`);
