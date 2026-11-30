import assert from 'node:assert/strict'
import test from 'node:test'
import {
  calculateTranscriptConfidence,
  createTranscriptAccumulator,
  FakeTranscriber,
  runTranscription,
  validateTranscriptSegment,
} from '../src/transcription.ts'

function segment(text, start, end, confidence = 0.9) {
  return {
    text,
    confidence,
    timing: { start_seconds: start, end_seconds: end },
  }
}

test('transcript segment schema trims text and accepts absent confidence scores', () => {
  assert.deepEqual(
    validateTranscriptSegment({
      text: '  hello  ',
      confidence: null,
      timing: { start_seconds: 0, end_seconds: 1.25 },
    }),
    segment('hello', 0, 1.25, null),
  )
})

test('transcript segment schema rejects invalid text, confidence, and timing', () => {
  const invalidSegments = [
    null,
    { ...segment('  ', 0, 1) },
    { ...segment('hello', 0, 1), confidence: 1.01 },
    { ...segment('hello', 0, 1), confidence: Number.NaN },
    { ...segment('hello', 0, 1), timing: { start_seconds: -1, end_seconds: 1 } },
    { ...segment('hello', 0, 1), timing: { start_seconds: 2, end_seconds: 1 } },
    { ...segment('hello', 0, 1), timing: { start_seconds: 0, end_seconds: Infinity } },
  ]

  for (const invalidSegment of invalidSegments) {
    assert.throws(() => validateTranscriptSegment(invalidSegment))
  }
})

test('accumulator preserves valid timing gaps and accepts touching segments', () => {
  const accumulator = createTranscriptAccumulator()
  accumulator.dispatch({ type: 'start' })
  accumulator.dispatch({ type: 'append', segment: segment('first', 0, 1) })
  accumulator.dispatch({ type: 'append', segment: segment('second', 1, 2) })
  accumulator.dispatch({ type: 'append', segment: segment('third', 3, 4) })

  const completed = accumulator.dispatch({
    type: 'complete',
    text: 'first second third',
  })

  assert.equal(completed.status, 'completed')
  assert.deepEqual(
    completed.segments.map(({ timing }) => timing.start_seconds),
    [0, 1, 3],
  )
})

test('accumulator rejects overlapping segments without corrupting collected state', () => {
  const accumulator = createTranscriptAccumulator()
  accumulator.dispatch({ type: 'start' })
  accumulator.dispatch({ type: 'append', segment: segment('first', 0, 1.5) })

  assert.throws(
    () => accumulator.dispatch({ type: 'append', segment: segment('overlap', 1, 2) }),
    /must not overlap/,
  )
  assert.equal(accumulator.state.status, 'collecting')
  assert.equal(accumulator.state.segments.length, 1)
})

test('confidence is a word-weighted average and stays unavailable without scores', () => {
  assert.equal(
    calculateTranscriptConfidence([
      segment('two words', 0, 1, 0.8),
      segment('one', 1, 2, 0.5),
    ]),
    0.7,
  )
  assert.equal(calculateTranscriptConfidence([segment('unscored phrase', 0, 1, null)]), null)
})

test('fake audio transcriber integrates with accumulator and emits completed confidence', async () => {
  const segments = [
    segment('hello there', 0, 0.8, 0.8),
    segment('how are you', 1.2, 2, 0.9),
  ]
  const accumulator = createTranscriptAccumulator()
  const changes = []
  const result = await runTranscription(
    { audio: new Blob(['recorded audio']), language: 'en' },
    new FakeTranscriber({ text: 'hello there how are you', segments }),
    accumulator,
    (state) => changes.push(state.status),
  )

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'hello there how are you')
  assert.equal(result.confidence, 0.86)
  assert.deepEqual(changes, ['idle', 'collecting', 'collecting', 'completed'])
})

test('audio pipeline marks overlapping provider segments failed and rejects', async () => {
  const accumulator = createTranscriptAccumulator()
  const transcriber = new FakeTranscriber({
    text: 'overlapping words',
    segments: [segment('first', 0, 1.5), segment('second', 1, 2)],
  })

  await assert.rejects(
    runTranscription({ audio: new Blob(['audio']) }, transcriber, accumulator),
    /must not overlap/,
  )
  assert.equal(accumulator.state.status, 'failed')
  assert.equal(accumulator.state.segments.length, 0)
})

test('fake transcriber rejects empty audio and cancelled requests', async () => {
  const transcriber = new FakeTranscriber({ text: 'hello', segments: [] })

  await assert.rejects(
    transcriber.transcribe({ audio: new Blob() }),
    /non-empty audio/,
  )
  await assert.rejects(
    transcriber.transcribe({
      audio: new Blob(['audio']),
      signal: AbortSignal.abort(),
    }),
    { name: 'AbortError' },
  )
})

test('accumulator requires a valid state transition before completion', () => {
  const accumulator = createTranscriptAccumulator()
  assert.throws(
    () => accumulator.dispatch({ type: 'complete', text: 'too early' }),
    /Only a collecting transcript/,
  )
  accumulator.dispatch({ type: 'start' })
  assert.throws(
    () => accumulator.dispatch({ type: 'complete', text: '  ' }),
    /must contain nonblank text/,
  )
})
