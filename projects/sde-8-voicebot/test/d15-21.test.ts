import { describe, expect, it } from "vitest";
import {
  ProviderTranscriptionError,
  TranscriptAccumulator,
  formatRedactedDiagnostic,
  parseBackendEventStream,
  transcribeAudioChunks,
  withMockFallback,
  type PcmAudioChunk,
  type TranscriptEvent,
  type TranscriptionProvider,
} from "../src/d15-21.js";
import { createLongSessionChunks } from "../src/regression-fixtures.js";

const audio: PcmAudioChunk = {
  id: "chunk-1",
  startMs: 0,
  sampleRateHz: 16_000,
  channels: 1,
  samples: Float32Array.from([0.1, 0.2, 0.1, -0.1]),
};

const segment = {
  id: "speech",
  text: "hello",
  startMs: 0,
  endMs: 1,
  confidence: 0.5,
} as const;

describe("consolidated D15-D21 pipeline", () => {
  it("transcribes with session/revision metadata and finalizes each chunk", async () => {
    const provider: TranscriptionProvider = {
      async transcribe() {
        return [{ ...segment, isFinal: true }];
      },
    };
    const events: TranscriptEvent[] = [];
    for await (const event of transcribeAudioChunks([audio], provider, {
      sessionId: "session-1",
      now: () => 1_700_000_000_000,
    })) events.push(event);

    expect(events.map((event) => event.type)).toEqual(["segment", "chunk", "complete"]);
    expect(events[0]).toMatchObject({
      sessionId: "session-1",
      revision: 1,
      type: "segment",
      segment: { id: "chunk-1:speech" },
    });
  });

  it("revises finalized segments and exposes confidence review", () => {
    const accumulator = new TranscriptAccumulator({
      sessionId: "session-1",
      expectedChunkIds: ["chunk-1"],
    });
    const base = {
      timestampMs: 1_700_000_000_000,
      language: "en",
      sessionId: "session-1",
      type: "segment" as const,
      isFinal: true,
    };
    accumulator.add({
      ...base,
      revision: 1,
      segment: { ...segment, id: "chunk-1:speech" },
    });
    accumulator.add({
      ...base,
      revision: 2,
      segment: { ...segment, id: "chunk-1:speech", text: "hello again" },
    });
    accumulator.add({
      type: "chunk",
      chunkId: "chunk-1",
      timestampMs: 1_700_000_000_001,
      language: "en",
      sessionId: "session-1",
    });
    accumulator.add({
      type: "complete",
      timestampMs: 1_700_000_000_002,
      language: "en",
      sessionId: "session-1",
    });

    expect(accumulator.finish()).toHaveLength(1);
    expect(accumulator.getTranscript()).toBe("hello again");
    expect(accumulator.getAggregateConfidence()).toBe(0.5);
    expect(accumulator.getLowConfidenceSegments(0.7)).toHaveLength(1);
  });

  it("rejects events without the configured session association", () => {
    const accumulator = new TranscriptAccumulator({ sessionId: "expected-session" });
    expect(() => accumulator.add({
      type: "complete",
      timestampMs: 1_700_000_000_000,
      language: "en",
    })).toThrow(/session does not match/);
  });

  it("falls back on quota failure and never falls back on cancellation", async () => {
    let fallbackCalls = 0;
    const primary: TranscriptionProvider = {
      async transcribe() {
        throw new ProviderTranscriptionError("PROVIDER_QUOTA_EXCEEDED", "Quota exceeded.", true);
      },
    };
    const fallback: TranscriptionProvider = {
      async transcribe() {
        fallbackCalls += 1;
        return [{ ...segment, isFinal: true }];
      },
    };
    const events = [];
    for await (const event of transcribeAudioChunks(
      [audio],
      withMockFallback(primary, fallback),
      { maxRetries: 0 },
    )) events.push(event);
    expect(events.at(-1)?.type).toBe("complete");
    expect(fallbackCalls).toBe(1);

    const controller = new AbortController();
    controller.abort();
    const cancelledEvents = [];
    for await (const event of transcribeAudioChunks(
      [audio],
      withMockFallback(primary, fallback),
      { signal: controller.signal, maxRetries: 0 },
    )) cancelledEvents.push(event);
    expect(cancelledEvents.at(-1)).toMatchObject({
      type: "error",
      error: { code: "TRANSCRIPTION_CANCELLED" },
    });
    expect(fallbackCalls).toBe(1);
  });

  it("parses out-of-order backend events and detects missing chunks", async () => {
    async function* sse(): AsyncIterable<string> {
      yield `data: ${JSON.stringify({
        type: "segment",
        timestampMs: 1_700_000_000_002,
        language: "en",
        isFinal: true,
        segment: { ...segment, id: "later", startMs: 900, endMs: 1_000 },
      })}\n`;
      yield `data: ${JSON.stringify({
        type: "complete",
        timestampMs: 1_700_000_000_003,
        language: "en",
      })}\n`;
    }

    const accumulator = new TranscriptAccumulator({ expectedChunkIds: ["missing"] });
    for await (const event of parseBackendEventStream(sse())) accumulator.add(event);
    expect(() => accumulator.finish()).toThrow(/Missing transcript chunks: missing/);
  });

  it("keeps a long session ordered and finalizes each synthetic chunk exactly once", async () => {
    const chunks = createLongSessionChunks(128);
    const expectedChunkIds = chunks.map((chunk) => chunk.id);
    const provider: TranscriptionProvider = {
      async transcribe() {
        return [{
          id: "speech",
          text: "synthetic",
          startMs: 0,
          endMs: 50,
          confidence: 0.9,
          isFinal: true,
        }];
      },
    };
    const accumulator = new TranscriptAccumulator({ expectedChunkIds });
    let completionEvents = 0;
    for await (const event of transcribeAudioChunks(chunks, provider, {
      sessionId: "long-session",
      now: () => 1_700_000_000_000,
    })) {
      if (event.type === "complete") completionEvents += 1;
      accumulator.add(event);
    }

    const finalized = accumulator.finish();
    expect(finalized).toHaveLength(128);
    expect(finalized[0]?.segment.startMs).toBe(0);
    expect(finalized.at(-1)?.segment.startMs).toBe(127_000);
    expect(completionEvents).toBe(1);
    expect(accumulator.getTranscript().split(" ")).toHaveLength(128);
  });

  it("keeps cancellation terminal during provider work and retry backoff", async () => {
    let fallbackCalls = 0;
    const fallback: TranscriptionProvider = {
      async transcribe() {
        fallbackCalls += 1;
        return [{ ...segment, isFinal: true }];
      },
    };
    const controller = new AbortController();
    let calls = 0;
    const inFlightProvider: TranscriptionProvider = {
      transcribe(_audio, { signal }) {
        calls += 1;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new DOMException("Cancelled.", "AbortError"));
          }, { once: true });
          setTimeout(() => controller.abort(), 0);
        });
      },
    };
    const events = [];
    for await (const event of transcribeAudioChunks(
      [audio],
      withMockFallback(inFlightProvider, fallback),
      { signal: controller.signal, maxRetries: 2 },
    )) events.push(event);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { code: "TRANSCRIPTION_CANCELLED", retryable: false },
    });
    expect(calls).toBe(1);
    expect(fallbackCalls).toBe(0);

    const backoffController = new AbortController();
    let retryCalls = 0;
    const retryProvider: TranscriptionProvider = {
      async transcribe() {
        retryCalls += 1;
        backoffController.abort();
        throw new ProviderTranscriptionError("PROVIDER_NETWORK_ERROR", "Offline.", true);
      },
    };
    const backoffEvents = [];
    for await (const event of transcribeAudioChunks([audio], retryProvider, {
      signal: backoffController.signal,
      maxRetries: 3,
      retryDelayMs: 50,
    })) backoffEvents.push(event);
    expect(backoffEvents.at(-1)).toMatchObject({
      type: "error",
      error: { code: "TRANSCRIPTION_CANCELLED", retryable: false },
    });
    expect(retryCalls).toBe(1);
  });

  it("emits redacted diagnostic JSON without message, transcript, or session data", () => {
    const diagnostic = {
      phase: "failed" as const,
      code: "TOKEN_SECRET_123",
      sessionId: "private-session",
      transcript: "private spoken text",
    };
    const rendered = formatRedactedDiagnostic(diagnostic);
    expect(rendered).toContain('"code":"OTHER"');
    expect(rendered).not.toContain("TOKEN_SECRET_123");
    expect(rendered).not.toContain("private-session");
    expect(rendered).not.toContain("private spoken text");
  });
});
