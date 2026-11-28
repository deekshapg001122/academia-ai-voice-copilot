import { describe, expect, it } from "vitest";
import {
  TranscriptAccumulatorError,
  TranscriptSegmentAccumulator,
  TranscriptStreamError,
} from "../src/accumulator.js";
import {
  invalidSegmentFixture,
  demoChunks,
  providerFailureFixture,
  syntheticAudioFixture,
  syntheticFixtureProvider,
} from "../src/fixtures.js";
import { preprocessAudioChunk, AudioPreprocessingError } from "../src/audio.js";
import {
  ProviderTranscriptionError,
  transcribeAudioChunks,
  type TranscriptionProvider,
} from "../src/orchestrator.js";
import {
  parseTranscriptEvent,
  parseTranscriptSegment,
  TranscriptValidationError,
  type TranscriptEvent,
  type ProviderTranscriptSegment,
  type TranscriptSegmentEvent,
} from "../src/schemas.js";
import {
  FakeTranscriber,
  type FakeAudioChunk,
  type Transcriber,
} from "../src/transcriber.js";

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of stream) result.push(item);
  return result;
}

function segmentEvent(
  overrides: Partial<TranscriptSegmentEvent> = {},
): TranscriptSegmentEvent {
  return {
    type: "segment",
    timestampMs: 1_700_000_000_100,
    language: "en",
    isFinal: true,
    segment: {
      id: "segment-1",
      text: "hello",
      startMs: 0,
      endMs: 500,
      confidence: 0.9,
    },
    ...overrides,
  };
}

function completeEvent(timestampMs = 1_700_000_000_600): TranscriptEvent {
  return { type: "complete", timestampMs, language: "en" };
}

describe("transcript schemas", () => {
  it("accepts a valid segment and preserves transcript spacing", () => {
    const segment = parseTranscriptSegment({
      id: "s1",
      text: " hello ",
      startMs: 0,
      endMs: 500,
      confidence: null,
    });

    expect(segment.text).toBe(" hello ");
    expect(segment.confidence).toBeNull();
  });

  it("rejects invalid time ranges and confidence with field paths", () => {
    expect(() => parseTranscriptSegment(invalidSegmentFixture)).toThrow(
      /endMs: Must be greater than startMs/,
    );
    expect(() =>
      parseTranscriptSegment({
        id: "s1",
        text: "hello",
        startMs: 0,
        endMs: 1,
        confidence: 1.01,
      }),
    ).toThrow(/confidence/);
  });

  it("rejects malformed transcript events clearly", () => {
    expect(() =>
      parseTranscriptEvent({
        type: "error",
        timestampMs: 1_700_000_000_000,
        language: "english",
        error: { code: "bad code", message: "", retryable: "no" },
      }),
    ).toThrow(TranscriptValidationError);
  });
});

describe("FakeTranscriber", () => {
  it("implements the provider-neutral interface and emits identical events for identical input", async () => {
    const transcriber: Transcriber<readonly FakeAudioChunk[]> = new FakeTranscriber();
    const first = await collect(transcriber.transcribe(demoChunks, { language: "en-US" }));
    const second = await collect(transcriber.transcribe(demoChunks, { language: "en-US" }));

    expect(second).toEqual(first);
    expect(first.at(-1)?.type).toBe("complete");
  });
});

describe("audio orchestration", () => {
  it("preprocesses audio to normalized mono 16 kHz PCM without changing duration", () => {
    const prepared = preprocessAudioChunk(syntheticAudioFixture);

    expect(prepared.sampleRateHz).toBe(16_000);
    expect(prepared.channels).toBe(1);
    expect(prepared.samples).toHaveLength(1_600);
    expect(Math.max(...Array.from(prepared.samples, Math.abs))).toBeCloseTo(0.95);
  });

  it("downmixes interleaved stereo before resampling", () => {
    const prepared = preprocessAudioChunk({
      ...syntheticAudioFixture,
      sampleRateHz: 16_000,
      channels: 2,
      samples: Float32Array.from([0.5, -0.5, 0.25, 0.25]),
    });

    expect(prepared.samples[0]).toBe(0);
    expect(prepared.samples[1]).toBeCloseTo(0.95);
  });

  it("rejects malformed or non-finite audio explicitly", () => {
    expect(() => preprocessAudioChunk({
      ...syntheticAudioFixture,
      samples: Float32Array.from([0, Number.NaN]),
    })).toThrow(AudioPreprocessingError);
  });

  it("converts provider interim/final results into validated transcript events", async () => {
    const events = await collect(transcribeAudioChunks(
      [syntheticAudioFixture],
      syntheticFixtureProvider,
      { language: "en-US", now: () => 1_700_000_000_000 },
    ));
    const accumulator = new TranscriptSegmentAccumulator();
    for (const event of events) accumulator.add(event);

    expect(events.map((event) => event.type)).toEqual([
      "segment",
      "segment",
      "complete",
    ]);
    expect(accumulator.finish()).toHaveLength(1);
    expect(accumulator.getTranscript()).toBe("Transcript ready.");
    expect(events[0]).toMatchObject({
      type: "segment",
      isFinal: false,
      segment: { id: "synthetic-prerecorded-001:speech-1" },
    });
  });

  it("suppresses duplicate provider updates and offsets segment timing by chunk start", async () => {
    const duplicate: ProviderTranscriptSegment = {
      id: "word",
      text: "hello",
      startMs: 10,
      endMs: 20,
      confidence: 1,
      isFinal: true,
    };
    const provider: TranscriptionProvider = {
      async transcribe() {
        return [duplicate, duplicate];
      },
    };
    const events = await collect(transcribeAudioChunks(
      [{ ...syntheticAudioFixture, startMs: 2_000 }],
      provider,
      { now: () => 1_700_000_000_000 },
    ));

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "segment",
      segment: { startMs: 2_010, endMs: 2_020 },
    });
  });

  it("retries retryable provider failures only within the configured bound", async () => {
    let attempts = 0;
    const provider: TranscriptionProvider = {
      async transcribe() {
        attempts += 1;
        if (attempts < 3) {
          throw new ProviderTranscriptionError("PROVIDER_BUSY", "Try again.", true);
        }
        return [];
      },
    };
    const events = await collect(transcribeAudioChunks(
      [syntheticAudioFixture],
      provider,
      { maxRetries: 2, retryDelayMs: 0 },
    ));

    expect(attempts).toBe(3);
    expect(events.at(-1)?.type).toBe("complete");
  });

  it("emits a normalized timeout error and does not retry beyond the bound", async () => {
    let attempts = 0;
    const provider: TranscriptionProvider = {
      transcribe() {
        attempts += 1;
        return new Promise(() => {});
      },
    };
    const events = await collect(transcribeAudioChunks(
      [syntheticAudioFixture],
      provider,
      { timeoutMs: 5, maxRetries: 1, retryDelayMs: 0 },
    ));

    expect(attempts).toBe(2);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { code: "PROVIDER_TIMEOUT", retryable: true },
    });
  });

  it("reports invalid audio and provider failures as terminal error events", async () => {
    const invalidAudio = { ...syntheticAudioFixture, samples: new Float32Array(0) };
    const audioEvents = await collect(transcribeAudioChunks([invalidAudio], syntheticFixtureProvider));
    const failedProvider: TranscriptionProvider = {
      async transcribe() {
        throw new Error("provider unavailable");
      },
    };
    const providerEvents = await collect(transcribeAudioChunks([syntheticAudioFixture], failedProvider));

    expect(audioEvents.at(-1)).toMatchObject({
      type: "error",
      error: { code: "INVALID_AUDIO", retryable: false },
    });
    expect(providerEvents.at(-1)).toMatchObject({
      type: "error",
      error: { code: "PROVIDER_ERROR", retryable: false },
    });
  });

  it("normalizes malformed provider segments without emitting partial success", async () => {
    const invalidProvider: TranscriptionProvider = {
      async transcribe() {
        return [{
          id: "too-long",
          text: "invalid timing",
          startMs: 0,
          endMs: 500,
          confidence: 0.9,
          isFinal: true,
        }];
      },
    };
    const events = await collect(transcribeAudioChunks(
      [syntheticAudioFixture],
      invalidProvider,
      { now: () => 1_700_000_000_000 },
    ));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "error",
      error: { code: "PROVIDER_INVALID_RESPONSE", retryable: false },
    });
  });
});

describe("TranscriptSegmentAccumulator", () => {
  it("orders out-of-order chunks and replaces interim text with the final segment", async () => {
    const accumulator = new TranscriptSegmentAccumulator();
    const events = await collect(new FakeTranscriber().transcribe(demoChunks));
    for (const event of events) accumulator.add(event);

    const segments = accumulator.finish();
    expect(segments.map((event) => event.segment.id)).toEqual([
      "segment-earlier",
      "segment-later",
    ]);
    expect(segments.every((event) => event.isFinal)).toBe(true);
    expect(accumulator.getTranscript()).toBe("Transcript world!");
  });

  it("rejects an interim regression after a final event", () => {
    const accumulator = new TranscriptSegmentAccumulator();
    accumulator.add(segmentEvent());

    expect(() =>
      accumulator.add(
        segmentEvent({
          timestampMs: 1_700_000_000_200,
          isFinal: false,
          segment: { ...segmentEvent().segment, text: "hel", confidence: null },
        }),
      ),
    ).toThrow(/Cannot replace final segment/);
  });

  it("reports invalid event payloads with the offending field", () => {
    const accumulator = new TranscriptSegmentAccumulator();
    expect(() =>
      accumulator.add(
        segmentEvent({
          segment: { ...segmentEvent().segment, confidence: 2 },
        }),
      ),
    ).toThrow(/segment.confidence/);
  });

  it("surfaces provider errors and keeps the failed stream terminal", () => {
    const accumulator = new TranscriptSegmentAccumulator();
    expect(() => accumulator.add(providerFailureFixture)).toThrow(
      TranscriptStreamError,
    );
    expect(() => accumulator.finish()).toThrow(/AUDIO_DECODE_FAILED/);
  });

  it("rejects incomplete streams and events after completion", () => {
    const incomplete = new TranscriptSegmentAccumulator();
    incomplete.add(segmentEvent());
    expect(() => incomplete.finish()).toThrow(/complete event/);

    const complete = new TranscriptSegmentAccumulator();
    complete.add(completeEvent());
    expect(() => complete.add(segmentEvent())).toThrow(
      TranscriptAccumulatorError,
    );
  });

  it("allows exact duplicate final events without duplicating output", () => {
    const accumulator = new TranscriptSegmentAccumulator();
    const final = segmentEvent();
    accumulator.add(final);
    accumulator.add({ ...final, timestampMs: final.timestampMs + 1 });
    accumulator.add(completeEvent());

    expect(accumulator.finish()).toHaveLength(1);
  });
});
