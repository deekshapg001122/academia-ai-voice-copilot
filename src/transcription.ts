export type TranscriptTiming = {
  start_seconds: number
  end_seconds: number
}

export type TranscriptSegment = {
  text: string
  confidence: number | null
  timing: TranscriptTiming
}

export type TranscriptionInput = {
  audio: Blob
  language?: string
  signal?: AbortSignal
}

export type TranscriptionResult = {
  text: string
  segments: TranscriptSegment[]
}

export interface Transcriber {
  transcribe(input: TranscriptionInput): Promise<TranscriptionResult>
}

export type TranscriptAccumulatorState =
  | { status: 'idle'; segments: [] }
  | { status: 'collecting'; segments: TranscriptSegment[] }
  | {
      status: 'completed'
      segments: TranscriptSegment[]
      text: string
      confidence: number | null
    }
  | { status: 'failed'; segments: TranscriptSegment[]; error: string }

export type TranscriptAccumulatorEvent =
  | { type: 'start' }
  | { type: 'append'; segment: TranscriptSegment }
  | { type: 'append_many'; segments: TranscriptSegment[] }
  | { type: 'complete'; text: string }
  | { type: 'fail'; error: string }
  | { type: 'reset' }

export interface TranscriptAccumulator {
  state: TranscriptAccumulatorState
  dispatch(event: TranscriptAccumulatorEvent): TranscriptAccumulatorState
}

export function calculateTranscriptConfidence(
  segments: readonly TranscriptSegment[],
): number | null {
  const scoredSegments = segments.filter(
    (segment) => segment.confidence !== null,
  )
  if (!scoredSegments.length) return null

  const totalWords = scoredSegments.reduce(
    (total, segment) => total + segment.text.trim().split(/\s+/).length,
    0,
  )
  if (!totalWords) return null

  const weightedConfidence = scoredSegments.reduce(
    (total, segment) =>
      total +
      (segment.confidence ?? 0) *
        segment.text.trim().split(/\s+/).length,
    0,
  )
  return Math.round((weightedConfidence / totalWords) * 10_000) / 10_000
}

export function validateTranscriptSegment(segment: unknown): TranscriptSegment {
  if (typeof segment !== 'object' || segment === null) {
    throw new Error('Transcript segment must be an object.')
  }

  const candidate = segment as Partial<TranscriptSegment>
  if (typeof candidate.text !== 'string' || !candidate.text.trim()) {
    throw new Error('Transcript segments must contain nonblank text.')
  }
  const timing = candidate.timing
  if (typeof timing !== 'object' || timing === null) {
    throw new Error('Transcript segment timing is required.')
  }
  if (
    typeof timing.start_seconds !== 'number' ||
    typeof timing.end_seconds !== 'number' ||
    !Number.isFinite(timing.start_seconds) ||
    !Number.isFinite(timing.end_seconds) ||
    timing.start_seconds < 0 ||
    timing.end_seconds < timing.start_seconds
  ) {
    throw new Error('Transcript segment timing must be finite and ordered.')
  }
  if (
    candidate.confidence !== null &&
    (typeof candidate.confidence !== 'number' ||
      !Number.isFinite(candidate.confidence) ||
      candidate.confidence < 0 ||
      candidate.confidence > 1)
  ) {
    throw new Error('Transcript segment confidence must be between 0 and 1.')
  }

  return {
    text: candidate.text.trim(),
    confidence: candidate.confidence ?? null,
    timing: {
      start_seconds: timing.start_seconds,
      end_seconds: timing.end_seconds,
    },
  }
}

function assertNoOverlap(
  previous: TranscriptSegment | undefined,
  next: TranscriptSegment,
): void {
  if (previous && next.timing.start_seconds < previous.timing.end_seconds) {
    throw new Error('Transcript segments must not overlap.')
  }
}

export function createTranscriptAccumulator(): TranscriptAccumulator {
  let state: TranscriptAccumulatorState = { status: 'idle', segments: [] }

  return {
    get state() {
      return state
    },
    dispatch(event) {
      switch (event.type) {
        case 'reset':
          state = { status: 'idle', segments: [] }
          break
        case 'start':
          if (state.status !== 'idle') {
            throw new Error('Reset the transcript accumulator before starting.')
          }
          state = { status: 'collecting', segments: [] }
          break
        case 'append':
          if (state.status !== 'collecting') {
            throw new Error('Transcript segments can only be appended while collecting.')
          }
          const segment = validateTranscriptSegment(event.segment)
          assertNoOverlap(state.segments.at(-1), segment)
          state = {
            status: 'collecting',
            segments: [...state.segments, segment],
          }
          break
        case 'append_many':
          if (state.status !== 'collecting') {
            throw new Error('Transcript segments can only be appended while collecting.')
          }
          {
            let previous = state.segments.at(-1)
            const validatedSegments = event.segments.map((candidate) => {
              const segment = validateTranscriptSegment(candidate)
              assertNoOverlap(previous, segment)
              previous = segment
              return segment
            })
            state = {
              status: 'collecting',
              segments: [...state.segments, ...validatedSegments],
            }
          }
          break
        case 'complete':
          if (state.status !== 'collecting') {
            throw new Error('Only a collecting transcript can be completed.')
          }
          if (!event.text.trim()) {
            throw new Error('A completed transcript must contain nonblank text.')
          }
          state = {
            status: 'completed',
            segments: state.segments,
            text: event.text.trim(),
            confidence: calculateTranscriptConfidence(state.segments),
          }
          break
        case 'fail':
          state = {
            status: 'failed',
            segments: state.status === 'collecting' ? state.segments : [],
            error: event.error,
          }
          break
      }
      return state
    },
  }
}

export async function runTranscription(
  input: TranscriptionInput,
  transcriber: Transcriber,
  accumulator: TranscriptAccumulator,
  onStateChange?: (state: TranscriptAccumulatorState) => void,
): Promise<TranscriptAccumulatorState> {
  const publishState = (event: TranscriptAccumulatorEvent) => {
    const state = accumulator.dispatch(event)
    onStateChange?.(state)
    return state
  }

  publishState({ type: 'reset' })
  publishState({ type: 'start' })

  try {
    const result = await transcriber.transcribe(input)
    if (result.segments.length) {
      publishState({ type: 'append_many', segments: result.segments })
    }
    return publishState({ type: 'complete', text: result.text })
  } catch (error) {
    publishState({
      type: 'fail',
      error: error instanceof Error ? error.message : 'Transcription failed.',
    })
    throw error
  }
}

export class FakeTranscriber implements Transcriber {
  private readonly result: TranscriptionResult

  constructor(result: TranscriptionResult) {
    this.result = result
  }

  async transcribe({
    audio,
    signal,
  }: TranscriptionInput): Promise<TranscriptionResult> {
    if (signal?.aborted) {
      throw new DOMException('Transcription was cancelled.', 'AbortError')
    }
    if (!audio.size) {
      throw new Error('Fake transcription requires a non-empty audio recording.')
    }

    return {
      text: this.result.text,
      segments: this.result.segments.map((segment) => ({
        ...segment,
        timing: { ...segment.timing },
      })),
    }
  }
}
