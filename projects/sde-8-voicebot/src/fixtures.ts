import type { FakeAudioChunk } from "./transcriber.js";
import type { TranscriptEvent } from "./schemas.js";
import type { PcmAudioChunk } from "./audio.js";
import type { ProviderTranscriptSegment } from "./schemas.js";
import type { TranscriptionProvider } from "./orchestrator.js";

export const demoChunks: readonly FakeAudioChunk[] = [
  {
    id: "segment-later",
    startMs: 900,
    durationMs: 420,
    interimText: "world",
    finalText: "world!",
    confidence: 0.96,
  },
  {
    id: "segment-earlier",
    startMs: 0,
    durationMs: 650,
    interimText: "transcrip",
    finalText: "Transcript",
    confidence: 0.91,
  },
];

export const providerFailureFixture: TranscriptEvent = {
  type: "error",
  timestampMs: 1_700_000_000_000,
  language: "en",
  error: {
    code: "AUDIO_DECODE_FAILED",
    message: "The mock audio chunk could not be decoded.",
    retryable: false,
  },
};

export const invalidSegmentFixture: unknown = {
  id: "invalid-segment",
  text: "invalid",
  startMs: 300,
  endMs: 200,
  confidence: 1.2,
};

const syntheticToneCycle = [
  0, 0.07, 0.1, 0.07, 0, -0.07, -0.1, -0.07,
] as const;

export const syntheticAudioFixture: PcmAudioChunk = {
  id: "synthetic-prerecorded-001",
  startMs: 0,
  sampleRateHz: 8_000,
  channels: 1,
  samples: Float32Array.from(
    { length: 800 },
    (_value, index) => syntheticToneCycle[index % syntheticToneCycle.length] ?? 0,
  ),
};

const syntheticTranscript: readonly ProviderTranscriptSegment[] = [
  {
    id: "speech-1",
    text: "Transcribing",
    startMs: 0,
    endMs: 100,
    confidence: null,
    isFinal: false,
  },
  {
    id: "speech-1",
    text: "Transcript ready.",
    startMs: 0,
    endMs: 100,
    confidence: 0.98,
    isFinal: true,
  },
];

export const syntheticFixtureProvider: TranscriptionProvider = {
  async transcribe(_audio, { signal }) {
    if (signal.aborted) {
      throw new DOMException("Transcription was cancelled.", "AbortError");
    }
    return syntheticTranscript;
  },
};
