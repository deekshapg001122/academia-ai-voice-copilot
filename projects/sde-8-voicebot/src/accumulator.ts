import {
  parseTranscriptEvent,
  type TranscriptError,
  type TranscriptSegmentEvent,
} from "./schemas.js";

export class TranscriptAccumulatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptAccumulatorError";
  }
}

export class TranscriptStreamError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(error: TranscriptError) {
    super(`${error.code}: ${error.message}`);
    this.name = "TranscriptStreamError";
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export class TranscriptSegmentAccumulator {
  readonly #segments = new Map<string, TranscriptSegmentEvent>();
  #complete = false;
  #failure: TranscriptError | undefined;

  add(input: unknown): void {
    if (this.#failure) {
      throw new TranscriptStreamError(this.#failure);
    }
    if (this.#complete) {
      throw new TranscriptAccumulatorError("Received a transcript event after completion.");
    }

    const event = parseTranscriptEvent(input);
    if (event.type === "error") {
      this.#failure = event.error;
      throw new TranscriptStreamError(event.error);
    }
    if (event.type === "complete") {
      this.#complete = true;
      return;
    }

    const existing = this.#segments.get(event.segment.id);
    if (!existing) {
      this.#segments.set(event.segment.id, event);
      return;
    }
    if (event.timestampMs < existing.timestampMs) {
      throw new TranscriptAccumulatorError(
        `Stale update for segment "${event.segment.id}".`,
      );
    }
    if (existing.isFinal) {
      if (!event.isFinal) {
        throw new TranscriptAccumulatorError(
          `Cannot replace final segment "${event.segment.id}" with an interim update.`,
        );
      }
      if (!sameFinalSegment(existing, event)) {
        throw new TranscriptAccumulatorError(
          `Conflicting final update for segment "${event.segment.id}".`,
        );
      }
      return;
    }

    this.#segments.set(event.segment.id, event);
  }

  getSegments(): TranscriptSegmentEvent[] {
    if (this.#failure) {
      throw new TranscriptStreamError(this.#failure);
    }
    return [...this.#segments.values()].sort(
      (left, right) =>
        left.segment.startMs - right.segment.startMs ||
        left.segment.endMs - right.segment.endMs ||
        left.segment.id.localeCompare(right.segment.id),
    );
  }

  getTranscript(): string {
    return this.getSegments()
      .filter((event) => event.isFinal)
      .map((event) => event.segment.text)
      .join(" ")
      .trim();
  }

  finish(): TranscriptSegmentEvent[] {
    if (this.#failure) {
      throw new TranscriptStreamError(this.#failure);
    }
    if (!this.#complete) {
      throw new TranscriptAccumulatorError(
        "Transcript stream ended without a complete event.",
      );
    }
    return this.getSegments();
  }
}

function sameFinalSegment(
  left: TranscriptSegmentEvent,
  right: TranscriptSegmentEvent,
): boolean {
  return (
    left.language === right.language &&
    left.segment.id === right.segment.id &&
    left.segment.text === right.segment.text &&
    left.segment.startMs === right.segment.startMs &&
    left.segment.endMs === right.segment.endMs &&
    left.segment.confidence === right.segment.confidence
  );
}
