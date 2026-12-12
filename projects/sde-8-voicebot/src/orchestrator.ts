import { preprocessAudioChunk, type PcmAudioChunk, type PreparedAudioChunk } from "./audio.js";
import {
  ProviderTranscriptSegmentSchema,
  parseTranscriptEvent,
  type TranscriptError,
  type TranscriptEvent,
  type TranscriptLanguage,
  type ProviderTranscriptSegment,
} from "./schemas.js";

export interface ProviderTranscriptionOptions {
  readonly language?: TranscriptLanguage | null;
  readonly signal: AbortSignal;
}

export interface TranscriptionProvider {
  transcribe(
    audio: PreparedAudioChunk,
    options: ProviderTranscriptionOptions,
  ): Promise<readonly ProviderTranscriptSegment[]>;
}

export function withMockFallback(
  primary: TranscriptionProvider,
  mock: TranscriptionProvider,
): TranscriptionProvider {
  return {
    async transcribe(audio, options) {
      try {
        return await primary.transcribe(audio, options);
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        const code = error instanceof ProviderTranscriptionError ? error.code : "";
        if (code === "PROVIDER_QUOTA_EXCEEDED" ||
            code === "PROVIDER_NETWORK_ERROR" ||
            code === "PROVIDER_TIMEOUT") {
          return mock.transcribe(audio, options);
        }
        throw error;
      }
    },
  };
}

export class ProviderTranscriptionError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = "ProviderTranscriptionError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface TranscriptionOrchestratorOptions {
  readonly language?: TranscriptLanguage | null;
  readonly sessionId?: string;
  readonly confidenceThreshold?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 100;

export async function* transcribeAudioChunks(
  chunks: AsyncIterable<PcmAudioChunk> | Iterable<PcmAudioChunk>,
  provider: TranscriptionProvider,
  options: TranscriptionOrchestratorOptions = {},
): AsyncIterable<TranscriptEvent> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError("timeoutMs must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new RangeError("maxRetries must be an integer between 0 and 5.");
  }
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError("retryDelayMs must be a non-negative safe integer.");
  }

  const language = options.language === undefined ? null : options.language;
  const sessionId = options.sessionId;
  if (sessionId !== undefined && (!sessionId.trim() || sessionId.length > 128)) {
    throw new RangeError("sessionId must contain 1–128 characters.");
  }
  const confidenceThreshold = options.confidenceThreshold;
  if (confidenceThreshold !== undefined &&
      (!Number.isFinite(confidenceThreshold) || confidenceThreshold < 0 || confidenceThreshold > 1)) {
    throw new RangeError("confidenceThreshold must be between 0 and 1.");
  }
  const now = options.now ?? Date.now;
  let lastTimestampMs = 0;
  const timestamp = (): number => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("now() must return a non-negative safe integer.");
    }
    lastTimestampMs = Math.max(value, lastTimestampMs);
    return lastTimestampMs;
  };

  const seenUpdates = new Set<string>();
  const revisions = new Map<string, number>();
  const emitError = (error: TranscriptError): TranscriptEvent =>
    parseTranscriptEvent({ type: "error", timestampMs: timestamp(), language, ...(sessionId ? { sessionId } : {}), error });

  for await (const chunk of chunks) {
    if (options.signal?.aborted) {
      yield emitError(cancelledError());
      return;
    }

    let prepared: PreparedAudioChunk;
    try {
      prepared = preprocessAudioChunk(chunk);
    } catch (error) {
      yield emitError({
        code: "INVALID_AUDIO",
        message: error instanceof Error ? error.message : "The audio chunk is invalid.",
        retryable: false,
      });
      return;
    }

    let segments: readonly ProviderTranscriptSegment[];
    try {
      const providerResult = await transcribeWithRetries(provider, prepared, options, {
        timeoutMs,
        maxRetries,
        retryDelayMs,
        ...(language !== undefined ? { language } : {}),
      });
      const parsed = Array.isArray(providerResult)
        ? providerResult.map((segment) => ProviderTranscriptSegmentSchema.safeParse(segment))
        : null;
      if (!parsed || parsed.some((result) => !result.success)) {
        const firstIssue = parsed?.find((result) => !result.success);
        throw new ProviderTranscriptionError(
          "PROVIDER_INVALID_RESPONSE",
          `Invalid provider transcript: ${firstIssue && !firstIssue.success ? firstIssue.error.issues[0]?.message ?? "invalid segment" : "expected an array"}`,
          false,
        );
      }
      segments = parsed.map((result) => result.success ? result.data : undefined)
        .filter((segment): segment is ProviderTranscriptSegment => segment !== undefined);
    } catch (error) {
      yield emitError(normalizeProviderError(error));
      return;
    }

    for (const providerSegment of segments) {
      try {
        if (providerSegment.endMs > (prepared.samples.length / prepared.sampleRateHz) * 1_000 + 1) {
          throw new ProviderTranscriptionError(
            "PROVIDER_INVALID_RESPONSE",
            "A transcript segment extends beyond its audio chunk.",
            false,
          );
        }
        const segmentId = `${chunk.id}:${providerSegment.id}`;
        if (segmentId.length > 128) {
          throw new ProviderTranscriptionError(
            "PROVIDER_INVALID_RESPONSE",
            "The audio and provider segment IDs exceed the transcript ID limit.",
            false,
          );
        }
        const updateKey = JSON.stringify([
          chunk.id,
          providerSegment.id,
          providerSegment.isFinal,
          providerSegment.text,
          providerSegment.startMs,
          providerSegment.endMs,
          providerSegment.confidence,
        ]);
        if (seenUpdates.has(updateKey)) continue;
        seenUpdates.add(updateKey);

        const revision = (revisions.get(segmentId) ?? 0) + 1;
        revisions.set(segmentId, revision);
        yield parseTranscriptEvent({
          type: "segment",
          timestampMs: timestamp(),
          language,
          ...(sessionId ? { sessionId } : {}),
          revision,
          isFinal: providerSegment.isFinal,
          segment: {
            id: segmentId,
            text: providerSegment.text,
            startMs: chunk.startMs + providerSegment.startMs,
            endMs: chunk.startMs + providerSegment.endMs,
            confidence: providerSegment.confidence,
          },
        });
      } catch (error) {
        yield emitError(normalizeProviderError(error));
        return;
      }
    }
  }

  yield parseTranscriptEvent({
    type: "complete",
    timestampMs: timestamp(),
    language,
    ...(sessionId ? { sessionId } : {}),
  });
}

interface RetryOptions {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryDelayMs: number;
  readonly language?: TranscriptLanguage | null;
}

async function transcribeWithRetries(
  provider: TranscriptionProvider,
  audio: PreparedAudioChunk,
  orchestratorOptions: TranscriptionOrchestratorOptions,
  retryOptions: RetryOptions,
): Promise<readonly ProviderTranscriptSegment[]> {
  for (let attempt = 0; ; attempt += 1) {
    if (orchestratorOptions.signal?.aborted) throw abortError();
    try {
      return await callProvider(
        provider,
        audio,
        retryOptions.language,
        orchestratorOptions.signal,
        retryOptions.timeoutMs,
      );
    } catch (error) {
      const normalized = normalizeProviderError(error);
      if (!normalized.retryable || attempt >= retryOptions.maxRetries) throw error;
      await delay(retryOptions.retryDelayMs * 2 ** attempt, orchestratorOptions.signal);
    }
  }
}

async function callProvider(
  provider: TranscriptionProvider,
  audio: PreparedAudioChunk,
  language: TranscriptLanguage | null | undefined,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<readonly ProviderTranscriptSegment[]> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let removeParentListener: (() => void) | undefined;
  const timeoutFailure = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new ProviderTranscriptionError("PROVIDER_TIMEOUT", "The transcription provider timed out.", true));
    }, timeoutMs);
  });
  const abortFailure = new Promise<never>((_resolve, reject) => {
    if (!parentSignal) return;
    const onAbort = (): void => {
      controller.abort();
      reject(abortError());
    };
    if (parentSignal.aborted) {
      onAbort();
    } else {
      parentSignal.addEventListener("abort", onAbort, { once: true });
      removeParentListener = () => parentSignal.removeEventListener("abort", onAbort);
    }
  });

  try {
    const request = provider.transcribe(audio, {
      ...(language !== undefined ? { language } : {}),
      signal: controller.signal,
    });
    return await Promise.race([request, timeoutFailure, abortFailure]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    removeParentListener?.();
  }
}

function normalizeProviderError(error: unknown): TranscriptError {
  if (error instanceof ProviderTranscriptionError) {
    const code = /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code : "PROVIDER_ERROR";
    const message = error.message.trim().slice(0, 1_000) || "The transcription provider failed.";
    return { code, message, retryable: error.retryable };
  }
  if (error instanceof Error && error.name === "AbortError") return cancelledError();
  return {
    code: "PROVIDER_ERROR",
    message: error instanceof Error
      ? error.message.trim().slice(0, 1_000) || "The transcription provider failed."
      : "The transcription provider failed.",
    retryable: false,
  };
}

function cancelledError(): TranscriptError {
  return {
    code: "TRANSCRIPTION_CANCELLED",
    message: "Transcription was cancelled.",
    retryable: false,
  };
}

function abortError(): Error {
  return new DOMException("Transcription was cancelled.", "AbortError");
}

function delay(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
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
