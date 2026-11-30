# Academia AI Voice Co-Pilot

A two-day, demo-oriented vertical slice of the AI Voice Co-Pilot described in the PRD, SDD, Technical Architecture and API Contracts. The PRD itself describes a **five-week** delivery roadmap; this README maps its work into the requested seven workstreams and compresses those into two build days.

## What this MVP demonstrates

- React web interface with typed chat, user-controlled microphone recording, opt-in browser dictation when server transcription is unavailable, and optional speech playback.
- User-initiated, one-frame screen capture. The selected frame is previewed and is sent to the configured AI provider only after the user sends a message.
- A FastAPI service that submits text and optional image context to an OpenAI-compatible vision-capable chat model.
- One allow-listed tool (`save_note`) with a separate plan → explicit approval → execution flow. When `DATABASE_URL` is configured, notes are durably stored per authenticated session.
- Request IDs, structured API errors, minimal request logging, input limits, and localhost-only CORS defaults.
- Bounded conversation history for follow-up questions. With PostgreSQL configured, it survives API restarts and is restored in the same browser session; local development without a database uses in-memory storage.

The demo does not continuously capture a screen, persist screenshots or voice recordings, write files, or execute arbitrary model-generated tools. A single screen image is held in backend memory until a successful chat, an explicit context clear, or a five-minute expiry. With `STT_PROVIDER=local`, microphone audio is processed on the backend computer and is not sent to an AI provider; the Whisper model is downloaded separately on first use. If browser dictation is explicitly enabled, the browser may process microphone audio using its speech service; this is disclosed in the UI and is not on-device transcription. If no `DATABASE_URL` is configured, conversation history and notes use development-only server memory. Do not share sensitive screen or voice content unless you are comfortable with the selected processing mode.

## Run locally on Windows

1. Install Node.js 20.19+ and Python 3.10+.
2. In the project folder, install the frontend packages:

   ```powershell
   npm install
   ```

3. Create and install the Python environment:

   ```powershell
   py -m venv .venv
   .\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
   Copy-Item backend\.env.example backend\.env
   ```

4. Configure a provider in `backend\.env` as described below. Keep API keys out of frontend files and never commit them.
5. In one PowerShell terminal, start the API:

   ```powershell
   .\.venv\Scripts\python.exe -m uvicorn app.main:app --app-dir backend --reload
   ```

6. In a second terminal, start the web app:

   ```powershell
   npm run dev
   ```

7. Open the localhost URL printed by Vite. Microphone and screen sharing require a browser that supports the relevant Web APIs; use a current Chrome or Edge release.

The API health check is at `http://localhost:8000/api/v1/health`. An unset provider key is reported explicitly as `AI setup needed`, and chat requests return a configuration error rather than a fake answer.

### Hosted OpenAI-compatible provider for local development

To get AI replies without installing a local model, configure `backend/.env` with your provider's API key, base URL, and model. For OpenAI, use `LLM_BASE_URL=https://api.openai.com/v1` and `LLM_MODEL=gpt-4o-mini`. Keep the key only in `backend/.env`, then restart the FastAPI server. The default local transcription setting remains `STT_PROVIDER=local`, so microphone audio is processed on the backend computer.

### Optional local chat with Ollama

Ollama is an alternative if you prefer local AI. Install Ollama from [ollama.com/download](https://ollama.com/download), then download the small text chat model:

```powershell
ollama pull qwen3:0.6b
```

In `backend\.env`, use `LLM_API_KEY=ollama`, `LLM_BASE_URL=http://localhost:11434/v1`, and `LLM_MODEL=qwen3:0.6b`. This smaller text-only model is suited to voice and typed chat; the co-pilot answers concisely by default and expands when asked. For screen-image questions, use a vision-capable model such as `qwen3-vl:2b` instead. For offline voice transcription, also use `STT_PROVIDER=local` and `LOCAL_STT_MODEL=tiny`, then install the backend requirements so `faster-whisper` is available. The small multilingual Whisper model downloads on the first voice request and runs on CPU using int8. Audio is processed locally; the first model download requires an internet connection. This computer has limited memory, so avoid loading the Ollama model and Whisper model at the same time if the system becomes slow. Keep Ollama running for chat. The Ollama API key value is a local placeholder and is not a paid credential.

To reduce cold-start delay, preload the chat model and keep it in memory for 30 minutes after use (about 1 GB of RAM while loaded):

```powershell
$body = @{ model = "qwen3:0.6b"; prompt = ""; stream = $false; keep_alive = "30m" } | ConvertTo-Json
Invoke-RestMethod -Uri "http://localhost:11434/api/generate" -Method Post -ContentType "application/json" -Body $body | Out-Null
```

## Managed production target (not deployed yet)

The selected target is Vercel (React frontend), Render (FastAPI backend), and Supabase (PostgreSQL and user authentication). The application has a Supabase email/password sign-in screen; the API verifies bearer tokens with Supabase and binds durable session ownership to the verified user ID. With `DATABASE_URL`, conversations, notes, and approval-gated actions are stored in PostgreSQL; screen images remain short-lived in backend memory and voice recordings are not retained. `APP_ENV=production` makes API authentication mandatory and the API returns `503` until the database and auth configuration are supplied. Database migrations are in `backend/migrations/001_initial_schema.sql`; Render runs `python -m app.migrate` as its pre-deploy command. `/api/v1/ready` checks that the database schema and chat provider are available.

Configure these values in the Vercel project settings and in a local frontend `.env` for development:

| Variable | Value |
|---|---|
| `VITE_API_BASE_URL` | Render API URL, with no trailing slash |
| `VITE_SUPABASE_URL` | Supabase project URL |
| `VITE_SUPABASE_ANON_KEY` | Supabase publishable/anon key; this is intended for browser use |

Configure these values in the Render service settings (never in Vite variables or source files):

| Variable | Value |
|---|---|
| `APP_ENV` | `production` (enables fail-closed authentication) |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_ANON_KEY` | Supabase publishable/anon key used to validate user sessions |
| `DATABASE_URL` | Supabase PostgreSQL connection URI; use a connection-pooler URI reachable from Render |
| `FRONTEND_ORIGINS` | Exact deployed Vercel origin(s), comma-separated |
| `LLM_API_KEY` | Secret from a hosted OpenAI-compatible AI provider |
| `LLM_BASE_URL` / `LLM_MODEL` | The provider's API base URL and model |
| `STT_PROVIDER` / `STT_MODEL` | `openai` and a model supported by your provider's transcription API |

Create a Supabase project, enable email/password sign-in, and add the Vercel production URL to Supabase's allowed site and redirect URLs. Create Vercel and Render projects from this repository; `vercel.json`, `render.yaml`, and `backend/Dockerfile` provide the frontend headers and backend service configuration. Set the Vercel frontend variables before building. Add Render secrets through its service dashboard; `render.yaml` deliberately prompts for non-synchronized environment values. Render applies the idempotent database schema before a deploy and uses `/api/v1/ready` as its health check.

Do not put a provider API key, Supabase service-role key, or database password in `VITE_*` variables, frontend files, or chat. Enter secrets only in the provider's private dashboard. Ollama at `localhost:11434` is only reachable from the computer running Ollama; it cannot provide chat to a cloud Render service.

**Cloud deployment is prepared, not yet deployed or validated.** The source is in the private [GitHub repository](https://github.com/deekshapg001122/academia-ai-voice-copilot), but this workspace has no configured Supabase project/database, Vercel or Render project, or hosted-provider credentials, so it cannot complete deployment or run a real external-provider smoke test. Complete the provider setup below, then verify `/api/v1/ready`, sign-up/sign-in, chat, transcription, session isolation between two accounts, and approved note creation before sharing the URL. Chat and hosted transcription currently use the same `LLM_BASE_URL` and `LLM_API_KEY`; choose a provider that supports both the configured vision-capable chat model and its audio transcription endpoint. A public deployment is not complete until these checks pass.

## Seven workstreams compressed into two days

| Workstream | Scope from the supplied requirements | Two-day placement |
|---|---|---|
| Day 1 — Product foundation | Define the vertical slice, data contracts, privacy boundary, and local project structure. | Day 1, morning |
| Day 2 — Voice interaction | Browser speech-to-text and optional text-to-speech. Typed input remains available as a fallback. | Day 1, morning |
| Day 3 — Context and AI | Explicit screen permission, one-frame capture, and context-aware multimodal AI response. | Day 1, afternoon |
| Day 4 — Agent and safety | Plan a note action, require approval, and execute only the fixed `save_note` tool. | Day 1, afternoon |
| Day 5 — UI integration | Connect chat, context, status, errors, approval, and saved-note views. | Day 2, morning |
| Day 6 — QA and security | Validate request schemas, API error shapes, approval enforcement, CORS, and build output. | Day 2, afternoon |
| Day 7 — Demo and handoff | Run the end-to-end demo, check setup instructions, and record remaining production gaps. | Day 2, end |

This is a frontend/backend web implementation, not a claim that every multi-week PRD item is finished. Native desktop packaging/system-wide controls, a separate OCR pipeline, document ingestion, richer configurable agent workflows, production privacy/legal review, and live cloud validation remain follow-up work. The initial PRD explicitly excludes unrestricted universal desktop control; only the fixed, user-approved note action is implemented here.

## API surface

- `GET /api/v1/health`
- `POST /api/v1/voice/transcribe`
- `POST /api/v1/context` and `DELETE /api/v1/context/{context_id}`
- `POST /api/v1/ai/chat`
- `POST /api/v1/agent/plan`
- `POST /api/v1/approvals`
- `POST /api/v1/tools/execute` (requires the approval ID returned by the approval endpoint)
- `GET /api/v1/notes?session_id=...`
- `GET /api/v1/sessions/{session_id}` (returns the current session's conversation and notes)
- `DELETE /api/v1/sessions/{session_id}/conversation` (clears that session's conversation, screen context, and pending actions)

Interactive API documentation is available at `http://localhost:8000/docs` when the backend is running.

The transcription response includes the complete `text` plus a `segments` array. Each segment has `text`, optional `confidence` (`0`–`1`, or `null`), and `timing` with `start_seconds` and `end_seconds`. The current transcription providers return full text only, so `segments` is empty until a provider supplies segment-level data. Frontend contracts and accumulator state/event types are in `src/transcription.ts`.

The frontend transcription pipeline uses `runTranscription` to pass audio through an injectable `Transcriber` and the transcript accumulator. `FakeTranscriber` accepts deterministic text/segment fixtures for development and tests. Aggregate confidence is a word-count-weighted mean of segment confidence values supplied by the transcriber; it remains unavailable (`null`) when no segment scores are provided.

Run transcription unit and integration tests with `npm test`. Segment timings must be ordered; overlaps fail transcription explicitly, while gaps and adjacent segments are preserved. Run the 10,000-segment accumulator benchmark with `npm run benchmark:transcription`; it reports elapsed time and throughput without imposing a machine-dependent pass/fail threshold.

## Checks

```powershell
npm run build
.\.venv\Scripts\python.exe -m unittest discover -s backend\tests -v
```

Manual end-to-end acceptance with the local Ollama configuration: confirm health, send a typed chat and review the reply, attach a screen frame and ask a question about it, then prepare a note and verify it is not saved until approved. If server transcription is not configured, opt in to browser dictation and review the transcript before sending it.
