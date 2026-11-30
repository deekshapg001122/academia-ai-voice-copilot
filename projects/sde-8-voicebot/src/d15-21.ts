import { z } from "zod";

const TimestampSchema = z.number().int().nonnegative().safe();
const LanguageSchema = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);

export const TranscriptSegmentSchema = z.object({
  id: z.string().trim().min(1).max(128),
  text: z.string().max(8_000).refine((value) => value.trim().length > 0),
  startMs: TimestampSchema,
  endMs: TimestampSchema,
  confidence: z.number().finite().min(0).max(1).nullable(),
}).strict().superRefine((segment, context) => {
  if (segment.endMs <= segment.startMs) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endMs"],
      message: "Must be greater than startMs.",
    });
  }
});

export const ProviderSegmentSchema = TranscriptSegmentSchema.extend({
  isFinal: z.boolean(),
}).strict();

const EventBaseSchema = z.object({
  timestampMs: TimestampSchema,
  language: LanguageSchema.nullable(),
  sessionId: z.string().trim().min(1).max(128).optional(),
  revision: z.number().int().min(1).safe().optional(),
});

export const TranscriptEventSchema = z.discriminatedUnion("type", [
  EventBaseSchema.extend({
    type: z.literal("segment"),
    isFinal: z.boolean(),
    segment: TranscriptSegmentSchema,
  }).strict(),
  EventBaseSchema.extend({
    type: z.literal("chunk"),
    chunkId: z.string().trim().min(1).max(128),
  }).strict(),
  EventBaseSchema.extend({ type: z.literal("complete") }).strict(),
  EventBaseSchema.extend({
    type: z.literal("error"),
    error: z.object({
      code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
      message: z.string().trim().min(1).max(1_000),
      retryable: z.boolean(),
    }).strict(),
  }).strict(),
]);

export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;
export type ProviderSegment = z.infer<typeof ProviderSegmentSchema>;
export type TranscriptEvent = z.infer<typeof TranscriptEventSchema>;
export type SegmentEvent = Extract<TranscriptEvent, { type: "segment" }>;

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

export interface ProviderOptions {
  readonly language?: string | null;
  readonly signal: AbortSignal;
}

export interface TranscriptionProvider {
  transcribe(
    audio: PreparedAudioChunk,
    options: ProviderOptions,
  ): Promise<readonly ProviderSegment[]>;
}

export class ProviderTranscriptionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ProviderTranscriptionError";
  }
}

export class TranscriptAccumulatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptAccumulatorError";
  }
}

export class TranscriptStreamError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(`${code}: ${message}`);
    this.name = "TranscriptStreamError";
  }
}

export interface OrchestratorOptions {
  readonly language?: string | null;
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export interface RedactedDiagnostic {
  readonly phase: "retry" | "completed" | "failed";
  readonly code?: string;
  readonly attempt?: number;
  readonly elapsedMs?: number;
}

const SAFE_DIAGNOSTIC_CODES = new Set([
  "TRANSCRIPTION_CANCELLED",
  "INVALID_AUDIO",
  "PROVIDER_INVALID_RESPONSE",
  "PROVIDER_TIMEOUT",
  "PROVIDER_ERROR",
  "PROVIDER_QUOTA_EXCEEDED",
  "PROVIDER_NETWORK_ERROR",
  "PROVIDER_BUSY",
]);

export function formatRedactedDiagnostic(diagnostic: RedactedDiagnostic): string {
  if (!["retry", "completed", "failed"].includes(diagnostic.phase)) {
    throw new RangeError("Unsupported diagnostic phase.");
  }
  const record: {
    component: "voice-transcription";
    phase: RedactedDiagnostic["phase"];
    code?: string;
    attempt?: number;
    elapsedMs?: number;
  } = {
    component: "voice-transcription",
    phase: diagnostic.phase,
  };
  if (diagnostic.code !== undefined) {
    record.code = SAFE_DIAGNOSTIC_CODES.has(diagnostic.code)
      ? diagnostic.code
      : "OTHER";
  }
  if (diagnostic.attempt !== undefined) {
    if (!Number.isSafeInteger(diagnostic.attempt) || diagnostic.attempt < 0) {
      throw new RangeError("Diagnostic attempt must be a non-negative safe integer.");
    }
    record.attempt = diagnostic.attempt;
  }
  if (diagnostic.elapsedMs !== undefined) {
    if (!Number.isFinite(diagnostic.elapsedMs) || diagnostic.elapsedMs < 0) {
      throw new RangeError("Diagnostic elapsedMs must be a non-negative finite number.");
    }
    record.elapsedMs = Math.round(diagnostic.elapsedMs);
  }
  return JSON.stringify(record);
}

export class AudioPreprocessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioPreprocessingError";
  }
}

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
  if (!chunk.samples.length || chunk.samples.length % chunk.channels !== 0) {
    throw new AudioPreprocessingError("Audio samples must be non-empty and evenly interleaved by channel.");
  }
  if (chunk.samples.some((sample) => !Number.isFinite(sample))) {
    throw new AudioPreprocessingError("Audio samples must all be finite numbers.");
  }

  const frames = chunk.samples.length / chunk.channels;
  const mono = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < chunk.channels; channel += 1) {
      sum += chunk.samples[frame * chunk.channels + channel] ?? 0;
    }
    mono[frame] = sum / chunk.channels;
  }

  const outputLength = Math.max(1, Math.round(frames * 16_000 / chunk.sampleRateHz));
  const resampled = new Float32Array(outputLength);
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * chunk.sampleRateHz / 16_000;
    const leftIndex = Math.min(Math.floor(position), frames - 1);
    const rightIndex = Math.min(leftIndex + 1, frames - 1);
    const fraction = position - leftIndex;
    resampled[index] = (mono[leftIndex] ?? 0) +
      ((mono[rightIndex] ?? 0) - (mono[leftIndex] ?? 0)) * fraction;
  }

  let peak = 0;
  for (const sample of resampled) peak = Math.max(peak, Math.abs(sample));
  if (peak) {
    const gain = 0.95 / peak;
    for (let index = 0; index < resampled.length; index += 1) {
      resampled[index] = Math.max(-1, Math.min(1, (resampled[index] ?? 0) * gain));
    }
  }
  return {
    id: chunk.id,
    startMs: chunk.startMs,
    sampleRateHz: 16_000,
    channels: 1,
    samples: resampled,
  };
}

const FALLBACK_CODES = new Set([
  "PROVIDER_QUOTA_EXCEEDED",
  "PROVIDER_NETWORK_ERROR",
  "PROVIDER_TIMEOUT",
]);

export function withMockFallback(
  primary: TranscriptionProvider,
  mock: TranscriptionProvider,
): TranscriptionProvider {
  return {
    async transcribe(audio, options) {
      try {
        return await primary.transcribe(audio, options);
      } catch (error) {
        if (options.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw abortError();
        }
        if (error instanceof ProviderTranscriptionError && FALLBACK_CODES.has(error.code)) {
          return mock.transcribe(audio, options);
        }
        throw error;
      }
    },
  };
}

export async function* transcribeAudioChunks(
  chunks: AsyncIterable<PcmAudioChunk> | Iterable<PcmAudioChunk>,
  provider: TranscriptionProvider,
  options: OrchestratorOptions = {},
): AsyncIterable<TranscriptEvent> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxRetries = options.maxRetries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 100;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("timeoutMs must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new RangeError("maxRetries must be an integer between 0 and 5.");
  }
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError("retryDelayMs must be a non-negative safe integer.");
  }
  if (options.sessionId !== undefined &&
      (!options.sessionId.trim() || options.sessionId.length > 128)) {
    throw new RangeError("sessionId must contain 1–128 characters.");
  }

  const language = options.language ?? null;
  const now = options.now ?? Date.now;
  let lastTimestamp = 0;
  const timestamp = (): number => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("now() must return a non-negative safe integer.");
    }
    lastTimestamp = Math.max(value, lastTimestamp);
    return lastTimestamp;
  };
  const metadata = options.sessionId ? { sessionId: options.sessionId } : {};
  const revisions = new Map<string, number>();
  const seen = new Set<string>();

  const emitError = (error: unknown): TranscriptEvent => {
    const normalized = normalizeError(error);
    return TranscriptEventSchema.parse({
      type: "error",
      timestampMs: timestamp(),
      language,
      ...metadata,
      error: normalized,
    });
  };

  for await (const chunk of chunks) {
    if (options.signal?.aborted) {
      yield emitError(abortError());
      return;
    }

    let audio: PreparedAudioChunk;
    try {
      audio = preprocessAudioChunk(chunk);
    } catch (error) {
      yield emitError(new ProviderTranscriptionError(
        "INVALID_AUDIO",
        error instanceof Error ? error.message : "The audio chunk is invalid.",
        false,
      ));
      return;
    }

    let result: readonly ProviderSegment[];
    try {
      result = await callWithRetries(provider, audio, {
        ...(language !== null ? { language } : {}),
        signal: options.signal ?? new AbortController().signal,
      }, {
        timeoutMs,
        maxRetries,
        retryDelayMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!Array.isArray(result)) throw new ProviderTranscriptionError(
        "PROVIDER_INVALID_RESPONSE",
        "Provider response must be an array of transcript segments.",
        false,
      );
      result = result.map((segment) => ProviderSegmentSchema.parse(segment));
    } catch (error) {
      yield emitError(error);
      return;
    }

    for (const segment of result) {
      const durationMs = audio.samples.length / audio.sampleRateHz * 1_000;
      if (segment.endMs > durationMs + 1) {
        yield emitError(new ProviderTranscriptionError(
          "PROVIDER_INVALID_RESPONSE",
          "A transcript segment extends beyond its audio chunk.",
          false,
        ));
        return;
      }
      const id = `${chunk.id}:${segment.id}`;
      if (id.length > 128) {
        yield emitError(new ProviderTranscriptionError(
          "PROVIDER_INVALID_RESPONSE",
          "The audio and provider segment IDs exceed the transcript ID limit.",
          false,
        ));
        return;
      }
      const updateKey = JSON.stringify([id, segment.isFinal, segment.text, segment.startMs, segment.endMs, segment.confidence]);
      if (seen.has(updateKey)) continue;
      seen.add(updateKey);
      const revision = (revisions.get(id) ?? 0) + 1;
      revisions.set(id, revision);
      const { isFinal, ...transcriptSegment } = segment;
      yield TranscriptEventSchema.parse({
        type: "segment",
        timestampMs: timestamp(),
        language,
        ...metadata,
        revision,
        isFinal,
        segment: {
          ...transcriptSegment,
          id,
          startMs: chunk.startMs + segment.startMs,
          endMs: chunk.startMs + segment.endMs,
        },
      });
    }
    yield TranscriptEventSchema.parse({
      type: "chunk",
      timestampMs: timestamp(),
      language,
      ...metadata,
      chunkId: chunk.id,
    });
  }

  yield TranscriptEventSchema.parse({
    type: "complete",
    timestampMs: timestamp(),
    language,
    ...metadata,
  });
}

interface RetryOptions {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryDelayMs: number;
  readonly signal?: AbortSignal;
}

async function callWithRetries(
  provider: TranscriptionProvider,
  audio: PreparedAudioChunk,
  options: ProviderOptions,
  retry: RetryOptions,
): Promise<readonly ProviderSegment[]> {
  for (let attempt = 0; ; attempt += 1) {
    if (retry.signal?.aborted) throw abortError();
    try {
      return await callWithTimeout(provider, audio, options, retry.timeoutMs);
    } catch (error) {
      const normalized = normalizeError(error);
      if (!normalized.retryable || attempt >= retry.maxRetries) throw error;
      await delay(retry.retryDelayMs * 2 ** attempt, retry.signal);
    }
  }
}

async function callWithTimeout(
  provider: TranscriptionProvider,
  audio: PreparedAudioChunk,
  options: ProviderOptions,
  timeoutMs: number,
): Promise<readonly ProviderSegment[]> {
  const controller = new AbortController();
  const abortParent = (): void => controller.abort();
  if (options.signal.aborted) abortParent();
  else options.signal.addEventListener("abort", abortParent, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeCancellationListener: (() => void) | undefined;
  try {
    const request = provider.transcribe(audio, { ...options, signal: controller.signal });
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ProviderTranscriptionError(
          "PROVIDER_TIMEOUT",
          "The transcription provider timed out.",
          true,
        ));
      }, timeoutMs);
    });
    const cancelled = new Promise<never>((_resolve, reject) => {
      if (options.signal.aborted) reject(abortError());
      else {
        const onAbort = (): void => reject(abortError());
        options.signal.addEventListener("abort", onAbort, { once: true });
        removeCancellationListener = () => options.signal.removeEventListener("abort", onAbort);
      }
    });
    return await Promise.race([request, timeout, cancelled]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    removeCancellationListener?.();
    options.signal.removeEventListener("abort", abortParent);
  }
}

function normalizeError(error: unknown): {
  code: string;
  message: string;
  retryable: boolean;
} {
  if (error instanceof Error && error.name === "AbortError") {
    return { code: "TRANSCRIPTION_CANCELLED", message: "Transcription was cancelled.", retryable: false };
  }
  if (error instanceof ProviderTranscriptionError) {
    return {
      code: /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : "PROVIDER_ERROR",
      message: error.message.trim().slice(0, 1_000) || "The transcription provider failed.",
      retryable: error.retryable,
    };
  }
  return {
    code: "PROVIDER_ERROR",
    message: error instanceof Error
      ? error.message.trim().slice(0, 1_000) || "The transcription provider failed."
      : "The transcription provider failed.",
    retryable: false,
  };
}

function abortError(): Error {
  return new DOMException("Transcription was cancelled.", "AbortError");
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class TranscriptAccumulator {
  readonly #segments = new Map<string, SegmentEvent>();
  readonly #revisions = new Map<string, number>();
  readonly #receivedChunks = new Set<string>();
  readonly #expectedChunks: readonly string[];
  readonly #sessionId: string | undefined;
  #complete = false;
  #failure?: TranscriptStreamError;

  constructor(options: { sessionId?: string; expectedChunkIds?: readonly string[] } = {}) {
    this.#sessionId = options.sessionId;
    this.#expectedChunks = [...(options.expectedChunkIds ?? [])];
  }

  add(input: unknown): void {
    if (this.#failure) throw this.#failure;
    if (this.#complete) throw new TranscriptAccumulatorError("Received a transcript event after completion.");
    const event = TranscriptEventSchema.parse(input);
    if (this.#sessionId && event.sessionId !== this.#sessionId) {
      throw new TranscriptAccumulatorError("Event session does not match the accumulator session.");
    }
    if (event.type === "error") {
      this.#failure = new TranscriptStreamError(
        event.error.code,
        event.error.message,
        event.error.retryable,
      );
      throw this.#failure;
    }
    if (event.type === "complete") {
      this.#complete = true;
      return;
    }
    if (event.type === "chunk") {
      this.#receivedChunks.add(event.chunkId);
      return;
    }

    const previousRevision = this.#revisions.get(event.segment.id) ?? 0;
    if (event.revision !== undefined && event.revision < previousRevision) {
      throw new TranscriptAccumulatorError(`Out-of-order revision for segment "${event.segment.id}".`);
    }
    if (event.revision !== undefined) this.#revisions.set(event.segment.id, event.revision);
    const chunkId = event.segment.id.split(":", 1)[0] ?? "";
    if (chunkId) this.#receivedChunks.add(chunkId);

    const existing = this.#segments.get(event.segment.id);
    if (existing && existing.isFinal && !event.isFinal) {
      throw new TranscriptAccumulatorError(`Cannot replace final segment "${event.segment.id}" with an interim update.`);
    }
    if (existing?.isFinal && event.isFinal) {
      if ((event.revision ?? 0) > (existing.revision ?? 0)) {
        this.#segments.set(event.segment.id, event);
        return;
      }
      if (!sameFinal(existing, event)) {
        throw new TranscriptAccumulatorError(`Conflicting final update for segment "${event.segment.id}".`);
      }
      return;
    }
    if (existing && event.timestampMs < existing.timestampMs) {
      throw new TranscriptAccumulatorError(`Stale update for segment "${event.segment.id}".`);
    }
    this.#segments.set(event.segment.id, event);
  }

  getSegments(): SegmentEvent[] {
    if (this.#failure) throw this.#failure;
    return [...this.#segments.values()].sort((left, right) =>
      left.segment.startMs - right.segment.startMs ||
      left.segment.endMs - right.segment.endMs ||
      left.segment.id.localeCompare(right.segment.id));
  }

  getTranscript(): string {
    return this.getSegments()
      .filter((event) => event.isFinal)
      .map((event) => event.segment.text)
      .join(" ")
      .trim();
  }

  getAggregateConfidence(): number | null {
    const finalSegments = this.getSegments().filter(
      (event) => event.isFinal && event.segment.confidence !== null,
    );
    let totalWords = 0;
    let weightedConfidence = 0;
    for (const event of finalSegments) {
      const words = event.segment.text.trim().split(/\s+/).length;
      totalWords += words;
      weightedConfidence += (event.segment.confidence ?? 0) * words;
    }
    return totalWords
      ? Math.round(weightedConfidence / totalWords * 10_000) / 10_000
      : null;
  }

  getLowConfidenceSegments(threshold: number): SegmentEvent[] {
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new RangeError("threshold must be between 0 and 1.");
    }
    return this.getSegments().filter((event) =>
      event.isFinal &&
      event.segment.confidence !== null &&
      event.segment.confidence < threshold);
  }

  finish(): SegmentEvent[] {
    if (this.#failure) throw this.#failure;
    if (!this.#complete) throw new TranscriptAccumulatorError("Transcript stream ended without a complete event.");
    const missing = this.#expectedChunks.filter((chunkId) => !this.#receivedChunks.has(chunkId));
    if (missing.length) {
      throw new TranscriptAccumulatorError(`Missing transcript chunks: ${missing.join(", ")}.`);
    }
    return this.getSegments();
  }
}

function sameFinal(left: SegmentEvent, right: SegmentEvent): boolean {
  return left.language === right.language &&
    left.segment.text === right.segment.text &&
    left.segment.startMs === right.segment.startMs &&
    left.segment.endMs === right.segment.endMs &&
    left.segment.confidence === right.segment.confidence;
}

export async function* parseBackendEventStream(
  stream: AsyncIterable<string>,
): AsyncIterable<TranscriptEvent> {
  let pending = "";
  for await (const part of stream) {
    pending += part;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload && payload !== "[DONE]") {
        yield TranscriptEventSchema.parse(JSON.parse(payload));
      }
    }
  }
  const line = pending.trim();
  if (line.startsWith("data:")) {
    const payload = line.slice(5).trim();
    if (payload && payload !== "[DONE]") {
      yield TranscriptEventSchema.parse(JSON.parse(payload));
    }
  }
}
