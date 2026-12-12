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
  readonly #sessionId: string | undefined;
  readonly #expectedChunkIds: readonly string[];
  readonly #receivedChunkIds = new Set<string>();
  readonly #revisions = new Map<string, number>();
  #complete = false;
  #failure: TranscriptError | undefined;

  constructor(options: {
    readonly sessionId?: string;
    readonly expectedChunkIds?: readonly string[];
  } = {}) {
    this.#sessionId = options.sessionId;
    this.#expectedChunkIds = [...(options.expectedChunkIds ?? [])];
  }

  add(input: unknown): void {
    if (this.#failure) {
      throw new TranscriptStreamError(this.#failure);
    }
    if (this.#complete) {
      throw new TranscriptAccumulatorError("Received a transcript event after completion.");
    }

    const event = parseTranscriptEvent(input);
    if (this.#sessionId && event.sessionId && event.sessionId !== this.#sessionId) {
      throw new TranscriptAccumulatorError(
        `Event belongs to session "${event.sessionId}", not "${this.#sessionId}".`,
      );
    }
    if (event.type === "error") {
      this.#failure = event.error;
      throw new TranscriptStreamError(event.error);
    }
    if (event.type === "complete") {
      this.#complete = true;
      return;
    }

    if (event.revision !== undefined) {
      const previousRevision = this.#revisions.get(event.segment.id) ?? 0;
      if (event.revision < previousRevision) {
        throw new TranscriptAccumulatorError(
          `Out-of-order revision ${event.revision} for segment "${event.segment.id}".`,
        );
      }
      this.#revisions.set(event.segment.id, event.revision);
    }
    const chunkId = event.segment.id.split(":", 1)[0];
    if (chunkId) this.#receivedChunkIds.add(chunkId);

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
      if (event.revision !== undefined &&
          (existing.revision ?? 0) < event.revision) {
        // A newer finalized revision supersedes the older final snapshot.
        this.#segments.set(event.segment.id, event);
        return;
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

  getAggregateConfidence(): number | null {
    const scored = this.getSegments()
      .filter((event) => event.isFinal && event.segment.confidence !== null);
    if (!scored.length) return null;
    let weighted = 0;
    let words = 0;
    for (const event of scored) {
      const count = event.segment.text.trim().split(/\s+/).length;
      weighted += (event.segment.confidence ?? 0) * count;
      words += count;
    }
    return words ? Math.round((weighted / words) * 10_000) / 10_000 : null;
  }

  getLowConfidenceSegments(threshold: number): TranscriptSegmentEvent[] {
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new RangeError("threshold must be between 0 and 1.");
    }
    return this.getSegments().filter((event) =>
      event.isFinal &&
      event.segment.confidence !== null &&
      (event.segment.confidence ?? 0) < threshold
    );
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
    if (this.#expectedChunkIds.length) {
      const missing = this.#expectedChunkIds.filter(
        (chunkId) => !this.#receivedChunkIds.has(chunkId),
      );
      if (missing.length) {
        throw new TranscriptAccumulatorError(
          `Missing transcript chunks: ${missing.join(", ")}.`,
        );
      }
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
