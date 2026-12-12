import { performance } from 'node:perf_hooks'
import {
  createTranscriptAccumulator,
  FakeTranscriber,
  runTranscription,
} from '../src/transcription.ts'

const segmentCount = 10_000
const segments = Array.from({ length: segmentCount }, (_, index) => ({
  text: `word${index}`,
  confidence: 0.95,
  timing: {
    start_seconds: index,
    end_seconds: index + 0.5,
  },
}))
const text = segments.map(({ text: word }) => word).join(' ')
const transcriber = new FakeTranscriber({ text, segments })
const accumulator = createTranscriptAccumulator()
const startedAt = performance.now()
const result = await runTranscription(
  { audio: new Blob(['benchmark audio']) },
  transcriber,
  accumulator,
)
const elapsedMs = performance.now() - startedAt

if (result.status !== 'completed' || result.segments.length !== segmentCount) {
  throw new Error('Transcription benchmark did not complete all segments.')
}

console.log(
  `Accumulated ${segmentCount.toLocaleString('en-US')} segments in ${elapsedMs.toFixed(2)} ms ` +
    `(${Math.round(segmentCount / (elapsedMs / 1_000)).toLocaleString('en-US')} segments/sec).`,
)
