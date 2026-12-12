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

## D15-D21 continuation

For a single-file D15-D21 reference implementation, see `src/d15-21.ts`. It
consolidates event schemas, audio preprocessing, provider retry/cancellation/fallback,
session and revision tracking, confidence review, chunk finalization, backend SSE
parsing, and ordered transcript accumulation. Its integration tests are in
`test/d15-21.test.ts`.

## Provider adapter setup

The pipeline intentionally has no vendor SDK or credential requirement. Implement
`TranscriptionProvider.transcribe(audio, options)` and return validated segment
objects with provider-relative millisecond timings, `confidence` (`0`–`1` or
`null`), and `isFinal`. Check `options.signal` before and during network work and
throw `ProviderTranscriptionError` with a stable code for quota, network, timeout,
or other provider failures. `withMockFallback` is for development/demo resilience;
its transcript is synthetic and must not be presented as a verified transcription.

Keep provider credentials in the trusted server environment, never in the browser,
fixtures, demo output, or source control. The provider adapter must avoid logging
audio, transcript text, authorization headers, full session IDs, and raw upstream
error messages. `formatRedactedDiagnostic` is a helper for allow-listed diagnostic
fields; it omits free-form data and only emits known provider error codes. Configure each
real provider's endpoint, model, authentication, and retention policy in the
backend that owns the credential; this project does not ship a vendor-specific
adapter or secret configuration.

## D22-D30 validation and handoff

- **D22-24 — latency benchmark:** `npm run benchmark:latency` warms up and measures
  300 runs against `approvedSyntheticAudio` and a deterministic mock provider. It
  reports p50, p95, and mean local pipeline latency; results are informational and
  machine-dependent, with no arbitrary latency pass threshold.
- **D25-27 — consistency and redaction:** `npm test` includes a 128-chunk synthetic
  long-session regression, exact-once completion, session association, cancellation
  during provider work and retry backoff, no fallback after cancellation, and
  checks that diagnostic output contains no transcript or session values.
- **D28-29 — setup and regressions:** provider adapter expectations and limitations
  are documented above. `src/regression-fixtures.ts` defines the approved
  synthetic-audio input and bounded long-session fixture generator; no human voice
  recordings or credentials are used.
- **D30 — demo and evidence:** run the commands below, attach their output to the PR,
  and record the measured benchmark summary and commit SHA in the PR description.
  The local demo uses a deterministic mock and requires no provider key.

```powershell
npm test
npm run build
npm run benchmark:latency
npm run demo:d15-30
```

The benchmark and checks above provide local integration evidence, not proof of a
live-provider integration. A merged PR requires pushing the branch, opening the PR,
review, and merge in the Git hosting service; those remote actions must be completed
by an authenticated repository collaborator.

The remaining delivery days extend the same provider-neutral pipeline rather than
creating a separate demo implementation:

- **D15-16 — revisions and finalization:** `sessionId` and monotonic `revision`
  metadata associate interim/final events with a recording session. The accumulator
  rejects stale revisions and session mismatches, computes aggregate confidence, and
  exposes low-confidence finals for review thresholds.
- **D17-18 — resilience:** `withMockFallback` switches to the deterministic mock
  provider for quota, network, and timeout failures. Explicit cancellation remains
  terminal and never invokes the fallback.
- **D19-20 — backend streaming:** `parseBackendEventStream` consumes server-sent
  `data:` events and feeds them into the existing ordered accumulator. Out-of-order
  chunks are assembled by timing, while `expectedChunkIds` makes missing chunks
  explicit at stream completion.
- **D21 — evidence and demo:** run `npm test`, `npm run build`, and
  `npm run demo:mock`. The test suite covers session/revision isolation, confidence
  thresholds, cancellation, quota/network fallback, SSE parsing, out-of-order
  events, and missing chunks. Open a pull request only after those commands pass,
  link the PR from the milestone note or release description, and use the mock demo
  as the zero-provider-key verification.
