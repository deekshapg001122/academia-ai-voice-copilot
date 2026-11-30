import {
  parseTranscriptEvent,
  type TranscriptEvent,
  type TranscriptLanguage,
} from "./schemas.js";

export interface TranscriptionOptions {
  readonly language?: TranscriptLanguage | null;
}

export interface Transcriber<Input> {
  transcribe(input: Input, options?: TranscriptionOptions): AsyncIterable<TranscriptEvent>;
}

export interface FakeAudioChunk {
  readonly id: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly interimText?: string;
  readonly finalText: string;
  readonly confidence: number | null;
}

export interface FakeTranscriberOptions {
  readonly baseTimestampMs?: number;
}

const DEFAULT_BASE_TIMESTAMP_MS = 1_700_000_000_000;

export class FakeTranscriber implements Transcriber<readonly FakeAudioChunk[]> {
  readonly #baseTimestampMs: number;

  constructor(options: FakeTranscriberOptions = {}) {
    const baseTimestampMs = options.baseTimestampMs ?? DEFAULT_BASE_TIMESTAMP_MS;
    if (!Number.isSafeInteger(baseTimestampMs) || baseTimestampMs < 0) {
      throw new RangeError("baseTimestampMs must be a non-negative safe integer.");
    }
    this.#baseTimestampMs = baseTimestampMs;
  }

  async *transcribe(
    chunks: readonly FakeAudioChunk[],
    options: TranscriptionOptions = {},
  ): AsyncIterable<TranscriptEvent> {
    const language = options.language === undefined ? "en" : options.language;
    let finalTimestampMs = this.#baseTimestampMs;

    for (const chunk of chunks) {
      const endMs = chunk.startMs + chunk.durationMs;
      finalTimestampMs = Math.max(finalTimestampMs, this.#baseTimestampMs + endMs);

      if (chunk.interimText !== undefined) {
        yield parseTranscriptEvent({
          type: "segment",
          timestampMs: this.#baseTimestampMs + chunk.startMs,
          language,
          isFinal: false,
          segment: {
            id: chunk.id,
            text: chunk.interimText,
            startMs: chunk.startMs,
            endMs,
            confidence: null,
          },
        });
      }

      yield parseTranscriptEvent({
        type: "segment",
        timestampMs: this.#baseTimestampMs + endMs,
        language,
        isFinal: true,
        segment: {
          id: chunk.id,
          text: chunk.finalText,
          startMs: chunk.startMs,
          endMs,
          confidence: chunk.confidence,
        },
      });
    }

    yield parseTranscriptEvent({
      type: "complete",
      timestampMs: finalTimestampMs,
      language,
    });
  }
}
