# acd_voicebot

Provider-neutral audio-to-transcript orchestration, transcript schemas, and ordered segment accumulator.

## Run

```powershell
npm install
npm test
npm run build
npm run demo:mock
```

The demo feeds a deterministic prerecorded synthetic PCM tone through audio preprocessing and a fixture transcription provider, prints transcript events, and assembles the final transcript. It requires no microphone, API key, or external provider.

`transcribeAudioChunks` is the provider boundary: it downmixes and linearly resamples PCM to mono 16 kHz, peak-normalizes the result, invokes the injected provider with an abort signal, and maps provider segments into validated transcript events. Provider timeouts and retryable failures use a bounded exponential retry policy; terminal failures are normalized into one error event. Duplicate interim/final updates are suppressed, provider-relative timing is offset to the chunk timeline, and a single completion event marks successful end-of-stream. The provider adapter contract is covered with deterministic synthetic audio in the tests.

## Transcript contracts

The runtime schemas are defined once in `src/schemas.ts`; the exported TypeScript types are inferred from those schemas. Parsers reject unknown fields and return `TranscriptValidationError` messages with field paths.

### `TranscriptSegment`

| Field | Type | Units / constraints |
|---|---|---|
| `id` | string | Stable, non-empty identifier, 1–128 characters; repeated for interim updates and its final segment. |
| `text` | string | Non-empty after trimming; original spacing is preserved; maximum 8,000 characters. |
| `startMs` | integer | Non-negative offset from the beginning of the audio chunk, in milliseconds. |
| `endMs` | integer | Millisecond offset; must be greater than `startMs`. |
| `confidence` | number or `null` | Finite probability from 0 to 1 inclusive; `null` means unavailable. |

### `TranscriptEvent`

All event variants require `timestampMs` (non-negative safe integer Unix epoch milliseconds) and `language` (BCP-47-style tag such as `en-US`, or `null` if unknown).

| Variant | Fields | Meaning |
|---|---|---|
| `segment` | `segment`, `isFinal` | A transcript hypothesis; `false` is interim and `true` is final. |
| `complete` | — | The transcriber completed the stream successfully. |
| `error` | `error.code`, `error.message`, `error.retryable` | Explicit provider/decoding failure. Codes are 2–64 uppercase letters, digits, or underscores; messages are non-empty and at most 1,000 characters. |

`Transcriber<Input>` is a generic async-event adapter contract. `FakeTranscriber` implements it without provider dependencies and uses a fixed event-time origin for reproducible output. `TranscriptSegmentAccumulator` validates incoming events, applies interim-to-final updates by segment ID, orders snapshots by audio start/end time and ID, and surfaces malformed input, terminal errors, late events, and incomplete streams.

## Mock fixture

`src/fixtures.ts` contains non-sensitive mock chunks intentionally supplied out of order. The demo and tests use the same fixture to verify deterministic events, chronological output, interim replacement, gaps, and failure handling. Audio files and environment secrets are ignored by Git.
