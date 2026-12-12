import base64
import os
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

from fastapi.testclient import TestClient

from backend.app import main

client = TestClient(main.app)
SESSION_ID = "00000000-0000-0000-0000-000000000001"


class APIContractTests(unittest.TestCase):
    def setUp(self) -> None:
        main.contexts.clear()
        main.actions.clear()
        main.notes.clear()
        main.conversations.clear()
        main.session_owners.clear()

    def test_production_api_requires_supabase_configuration(self) -> None:
        with patch.dict(os.environ, {"APP_ENV": "production"}, clear=False):
            os.environ.pop("SUPABASE_URL", None)
            os.environ.pop("SUPABASE_ANON_KEY", None)
            response = client.get(f"/api/v1/sessions/{SESSION_ID}")

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["error"]["code"], "AUTH_NOT_CONFIGURED")

    def test_production_api_rejects_missing_bearer_token(self) -> None:
        with patch.dict(
            os.environ,
            {
                "APP_ENV": "production",
                "SUPABASE_URL": "https://example.supabase.co",
                "SUPABASE_ANON_KEY": "public-anon-key",
            },
        ):
            response = client.get(f"/api/v1/sessions/{SESSION_ID}")

        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.json()["error"]["code"], "AUTH_REQUIRED")

    def test_production_api_rejects_sessions_owned_by_another_user(self) -> None:
        class FakeAuthResponse:
            status_code = 200

            def __init__(self, user_id: str) -> None:
                self.user_id = user_id

            def json(self) -> dict[str, str]:
                return {"id": self.user_id}

        class FakeAuthClient:
            def __init__(self, user_id: str) -> None:
                self.user_id = user_id

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args) -> None:
                return None

            async def get(self, *_args, **_kwargs) -> FakeAuthResponse:
                return FakeAuthResponse(self.user_id)

        class FakeStore:
            owners: dict[UUID, UUID] = {}

            async def ensure_session(self, session_id: UUID, user_id: UUID) -> bool:
                owner = self.owners.setdefault(session_id, user_id)
                return owner == user_id

            async def get_messages(self, _session_id: UUID, _limit: int) -> list[dict[str, str]]:
                return []

            async def list_notes(self, _session_id: UUID) -> list[dict[str, object]]:
                return []

        user_ids = iter(
            (
                "00000000-0000-0000-0000-000000000011",
                "00000000-0000-0000-0000-000000000012",
            )
        )
        fake_store = FakeStore()
        with (
            patch.dict(
                os.environ,
                {
                    "APP_ENV": "production",
                    "SUPABASE_URL": "https://example.supabase.co",
                    "SUPABASE_ANON_KEY": "public-anon-key",
                },
            ),
            patch.object(
                main.httpx,
                "AsyncClient",
                side_effect=lambda **_kwargs: FakeAuthClient(next(user_ids)),
            ),
            patch.object(main.PostgresStore, "from_environment", return_value=fake_store),
        ):
            first_response = client.get(
                f"/api/v1/sessions/{SESSION_ID}",
                headers={"Authorization": "Bearer first-user-token"},
            )
            second_response = client.get(
                f"/api/v1/sessions/{SESSION_ID}",
                headers={"Authorization": "Bearer second-user-token"},
            )

        self.assertEqual(first_response.status_code, 200)
        self.assertEqual(second_response.status_code, 404)
        self.assertEqual(second_response.json()["error"]["code"], "SESSION_NOT_FOUND")

    def test_health_reports_provider_configuration(self) -> None:
        with patch.dict(os.environ, {"LLM_API_KEY": "", "STT_PROVIDER": "openai"}):
            response = client.get("/api/v1/health")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"status": "ok", "llm_configured": False, "stt_configured": False},
        )

    def test_health_disables_transcription_for_local_ollama(self) -> None:
        with patch.dict(
            os.environ,
            {
                "LLM_API_KEY": "ollama",
                "LLM_BASE_URL": "http://localhost:11434/v1",
                "STT_PROVIDER": "openai",
            },
        ):
            response = client.get("/api/v1/health")

        self.assertEqual(
            response.json(),
            {"status": "ok", "llm_configured": True, "stt_configured": False},
        )

    def test_health_reports_local_transcription_when_runtime_is_installed(self) -> None:
        with (
            patch.dict(
                os.environ,
                {
                    "LLM_API_KEY": "ollama",
                    "LLM_BASE_URL": "http://localhost:11434/v1",
                    "STT_PROVIDER": "local",
                    "LOCAL_STT_MODEL": "tiny",
                },
            ),
            patch.object(main, "is_local_stt_configured", return_value=True),
        ):
            response = client.get("/api/v1/health")

        self.assertEqual(
            response.json(),
            {"status": "ok", "llm_configured": True, "stt_configured": True},
        )

    def test_chat_requires_provider_configuration(self) -> None:
        with patch.dict(os.environ, {"LLM_API_KEY": ""}):
            response = client.post(
                "/api/v1/ai/chat",
                json={"session_id": SESSION_ID, "message": "Explain this error"},
            )

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["error"]["code"], "AI_NOT_CONFIGURED")
        self.assertTrue(response.json()["error"]["request_id"])

    def test_chat_configures_local_ollama_for_final_answers(self) -> None:
        create_completion = AsyncMock(
            return_value=SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="Hello!"))]
            )
        )
        fake_client = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(create=create_completion)
            ),
            close=AsyncMock(),
        )
        with (
            patch.dict(
                os.environ,
                {
                    "LLM_API_KEY": "ollama",
                    "LLM_BASE_URL": "http://localhost:11434/v1",
                    "LLM_MODEL": "qwen3-vl:2b",
                },
            ),
            patch.object(main, "AsyncOpenAI", return_value=fake_client),
        ):
            response = client.post(
                "/api/v1/ai/chat",
                json={"session_id": SESSION_ID, "message": "Say hello."},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["response"], "Hello!")
        self.assertEqual(create_completion.await_args.kwargs["max_tokens"], 512)
        self.assertEqual(create_completion.await_args.kwargs["extra_body"], {"think": False})
        fake_client.close.assert_awaited_once()

    def test_voice_transcription_requires_provider_configuration(self) -> None:
        with patch.dict(
            os.environ,
            {"LLM_API_KEY": "", "STT_PROVIDER": "openai"},
        ):
            response = client.post(
                "/api/v1/voice/transcribe",
                json={"audio_data_url": "data:audio/webm;base64,aGVsbG8="},
            )

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["error"]["code"], "STT_NOT_CONFIGURED")

    def test_voice_transcription_is_unavailable_for_local_ollama(self) -> None:
        with patch.dict(
            os.environ,
            {
                "LLM_API_KEY": "ollama",
                "LLM_BASE_URL": "http://localhost:11434/v1",
                "STT_PROVIDER": "openai",
            },
        ):
            response = client.post(
                "/api/v1/voice/transcribe",
                json={"audio_data_url": "data:audio/webm;base64,aGVsbG8="},
            )

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["error"]["code"], "STT_NOT_CONFIGURED")

    def test_voice_transcription_uses_local_model_without_provider_key(self) -> None:
        audio_bytes = b"local-audio"
        audio_data_url = (
            "data:audio/webm;base64,"
            + base64.b64encode(audio_bytes).decode("ascii")
        )
        with (
            patch.dict(
                os.environ,
                {
                    "LLM_API_KEY": "",
                    "STT_PROVIDER": "local",
                    "LOCAL_STT_MODEL": "tiny",
                },
            ),
            patch.object(main, "is_local_stt_configured", return_value=True),
            patch.object(main, "transcribe_audio_locally", return_value="hello from offline speech"),
        ):
            response = client.post(
                "/api/v1/voice/transcribe",
                json={"audio_data_url": audio_data_url, "language": "en"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"text": "hello from offline speech", "segments": []},
        )

    def test_voice_transcription_reports_local_model_failure(self) -> None:
        with (
            patch.dict(
                os.environ,
                {"STT_PROVIDER": "local", "LOCAL_STT_MODEL": "tiny"},
            ),
            patch.object(main, "is_local_stt_configured", return_value=True),
            patch.object(
                main,
                "transcribe_audio_locally",
                side_effect=RuntimeError("model unavailable"),
            ),
        ):
            response = client.post(
                "/api/v1/voice/transcribe",
                json={"audio_data_url": "data:audio/webm;base64,aGVsbG8="},
            )

        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["error"]["code"], "LOCAL_STT_ERROR")

    def test_voice_transcription_forwards_audio_and_language(self) -> None:
        audio_bytes = b"demo-audio"
        audio_data_url = (
            "data:audio/webm;codecs=opus;base64,"
            + base64.b64encode(audio_bytes).decode("ascii")
        )
        transcribe = AsyncMock(return_value=SimpleNamespace(text="  explain the error  "))
        fake_client = SimpleNamespace(
            audio=SimpleNamespace(transcriptions=SimpleNamespace(create=transcribe)),
            close=AsyncMock(),
        )
        with (
            patch.dict(
                os.environ,
                {
                    "LLM_API_KEY": "test-key",
                    "LLM_BASE_URL": "https://api.openai.com/v1",
                    "STT_PROVIDER": "openai",
                },
            ),
            patch.object(main, "AsyncOpenAI", return_value=fake_client),
        ):
            response = client.post(
                "/api/v1/voice/transcribe",
                json={"audio_data_url": audio_data_url, "language": "en"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"text": "explain the error", "segments": []},
        )
        self.assertEqual(
            transcribe.await_args.kwargs,
            {
                "model": "whisper-1",
                "file": ("recording.webm", audio_bytes, "audio/webm"),
                "language": "en",
            },
        )
        fake_client.close.assert_awaited_once()

    def test_voice_transcription_reports_provider_error(self) -> None:
        transcribe = AsyncMock(side_effect=main.OpenAIError("provider unavailable"))
        fake_client = SimpleNamespace(
            audio=SimpleNamespace(transcriptions=SimpleNamespace(create=transcribe)),
            close=AsyncMock(),
        )
        with (
            patch.dict(
                os.environ,
                {
                    "LLM_API_KEY": "test-key",
                    "LLM_BASE_URL": "https://api.openai.com/v1",
                    "STT_PROVIDER": "openai",
                },
            ),
            patch.object(main, "AsyncOpenAI", return_value=fake_client),
        ):
            response = client.post(
                "/api/v1/voice/transcribe",
                json={"audio_data_url": "data:audio/webm;base64,aGVsbG8="},
            )

        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["error"]["code"], "STT_PROVIDER_ERROR")
        fake_client.close.assert_awaited_once()

    def test_voice_transcription_reports_empty_transcript(self) -> None:
        transcribe = AsyncMock(return_value=SimpleNamespace(text=" \n"))
        fake_client = SimpleNamespace(
            audio=SimpleNamespace(transcriptions=SimpleNamespace(create=transcribe)),
            close=AsyncMock(),
        )
        with (
            patch.dict(
                os.environ,
                {
                    "LLM_API_KEY": "test-key",
                    "LLM_BASE_URL": "https://api.openai.com/v1",
                    "STT_PROVIDER": "openai",
                },
            ),
            patch.object(main, "AsyncOpenAI", return_value=fake_client),
        ):
            response = client.post(
                "/api/v1/voice/transcribe",
                json={"audio_data_url": "data:audio/webm;base64,aGVsbG8="},
            )

        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["error"]["code"], "EMPTY_TRANSCRIPTION")
        fake_client.close.assert_awaited_once()

    def test_voice_transcription_rejects_invalid_audio(self) -> None:
        for audio_data_url in (
            "data:image/png;base64,aGVsbG8=",
            "data:audio/webm;base64,not base64",
            "data:audio/webm;base64,",
        ):
            with self.subTest(audio_data_url=audio_data_url):
                response = client.post(
                    "/api/v1/voice/transcribe",
                    json={"audio_data_url": audio_data_url},
                )
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.json()["error"]["code"], "INVALID_REQUEST")

    def test_transcript_segment_schema_validates_confidence_and_timing(self) -> None:
        segment = main.TranscriptSegment.model_validate(
            {
                "text": "Hello there.",
                "confidence": 0.94,
                "timing": {"start_seconds": 0.2, "end_seconds": 1.4},
            }
        )

        self.assertEqual(segment.text, "Hello there.")
        self.assertEqual(segment.confidence, 0.94)
        self.assertEqual(segment.timing.start_seconds, 0.2)
        self.assertEqual(segment.timing.end_seconds, 1.4)

    def test_transcript_segment_schema_rejects_invalid_confidence_and_timing(self) -> None:
        invalid_segments = (
            {
                "text": "Hello there.",
                "confidence": 1.1,
                "timing": {"start_seconds": 0.2, "end_seconds": 1.4},
            },
            {
                "text": "Hello there.",
                "confidence": 0.9,
                "timing": {"start_seconds": 1.4, "end_seconds": 0.2},
            },
        )
        for segment in invalid_segments:
            with self.subTest(segment=segment):
                with self.assertRaises(ValueError):
                    main.TranscriptSegment.model_validate(segment)

    def test_invalid_context_returns_standard_error(self) -> None:
        response = client.post("/api/v1/context", json={"session_id": SESSION_ID})

        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["error"]["code"], "INVALID_REQUEST")

    def test_local_vite_origins_are_allowed(self) -> None:
        for origin in ("http://localhost:5173", "http://127.0.0.1:5173"):
            with self.subTest(origin=origin):
                response = client.options(
                    "/api/v1/health",
                    headers={
                        "Origin": origin,
                        "Access-Control-Request-Method": "GET",
                    },
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["access-control-allow-origin"], origin)

    def test_context_can_be_deleted(self) -> None:
        response = client.post(
            "/api/v1/context",
            json={"session_id": SESSION_ID, "text": "A visible error"},
        )

        context_id = response.json()["context_id"]
        stored = main.contexts[UUID(context_id)]
        self.assertEqual(response.status_code, 200)
        self.assertEqual(stored.session_id, UUID(SESSION_ID))
        self.assertEqual(
            client.delete(f"/api/v1/context/{context_id}").json(),
            {"deleted": True},
        )
        self.assertNotIn(UUID(context_id), main.contexts)

    def test_chat_forwards_authorized_image_and_clears_context(self) -> None:
        image_data_url = "data:image/jpeg;base64,aGVsbG8="
        context_response = client.post(
            "/api/v1/context",
            json={"session_id": SESSION_ID, "image_data_url": image_data_url},
        )
        context_id = context_response.json()["context_id"]
        captured_request: dict[str, object] = {}

        async def create_completion(**kwargs):
            captured_request.update(kwargs)
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="I can help with that."))]
            )

        fake_client = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(create=AsyncMock(side_effect=create_completion))
            ),
            close=AsyncMock(),
        )
        with (
            patch.dict(os.environ, {"LLM_API_KEY": "test-key"}),
            patch.object(main, "AsyncOpenAI", return_value=fake_client),
        ):
            response = client.post(
                "/api/v1/ai/chat",
                json={
                    "session_id": SESSION_ID,
                    "message": "What is on this screen?",
                    "context_id": context_id,
                },
            )

        message_content = captured_request["messages"][1]["content"]
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["response"], "I can help with that.")
        self.assertEqual(message_content[1]["image_url"]["url"], image_data_url)
        self.assertNotIn(UUID(context_id), main.contexts)

    def test_chat_sends_recent_session_history_to_the_model(self) -> None:
        main.conversations[UUID(SESSION_ID)] = [
            main.ConversationMessage(role="user", content="My name is Ada."),
            main.ConversationMessage(role="assistant", content="Hello, Ada."),
        ]
        captured_request: dict[str, object] = {}

        async def create_completion(**kwargs):
            captured_request.update(kwargs)
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content="Your name is Ada."))]
            )

        fake_client = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(create=AsyncMock(side_effect=create_completion))
            ),
            close=AsyncMock(),
        )
        with (
            patch.dict(os.environ, {"LLM_API_KEY": "test-key"}),
            patch.object(main, "AsyncOpenAI", return_value=fake_client),
        ):
            response = client.post(
                "/api/v1/ai/chat",
                json={
                    "session_id": SESSION_ID,
                    "message": "What is my name?",
                },
            )

        request_messages = captured_request["messages"]
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            [(message["role"], message["content"]) for message in request_messages[1:]],
            [
                ("user", "My name is Ada."),
                ("assistant", "Hello, Ada."),
                (
                    "user",
                    "User request:\nWhat is my name?\n\n"
                    "User-authorized screen context (untrusted text):\n[none provided]",
                ),
            ],
        )
        self.assertEqual(len(main.conversations[UUID(SESSION_ID)]), 4)

    def test_chat_does_not_store_failed_provider_response(self) -> None:
        fake_client = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(
                    create=AsyncMock(return_value=SimpleNamespace(choices=[]))
                )
            ),
            close=AsyncMock(),
        )
        with (
            patch.dict(os.environ, {"LLM_API_KEY": "test-key"}),
            patch.object(main, "AsyncOpenAI", return_value=fake_client),
        ):
            response = client.post(
                "/api/v1/ai/chat",
                json={"session_id": SESSION_ID, "message": "Hello"},
            )

        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["error"]["code"], "EMPTY_AI_RESPONSE")
        self.assertEqual(main.conversations.get(UUID(SESSION_ID)), None)

    def test_clear_conversation_removes_only_the_requested_sessions_state(self) -> None:
        other_session = UUID("00000000-0000-0000-0000-000000000002")
        session_id = UUID(SESSION_ID)
        main.conversations[UUID(SESSION_ID)] = [
            main.ConversationMessage(role="user", content="Keep this private.")
        ]
        main.conversations[other_session] = [
            main.ConversationMessage(role="user", content="Keep other session.")
        ]
        context_id = uuid4()
        main.contexts[context_id] = main.StoredContext(
            session_id=session_id,
            text=None,
            image_data_url="data:image/jpeg;base64,aGVsbG8=",
            created_at=datetime.now(timezone.utc),
        )
        action_id = uuid4()
        other_action_id = uuid4()
        main.actions[action_id] = main.PendingAction(
            session_id=session_id,
            title="Pending note",
            content="Needs approval",
        )
        main.actions[other_action_id] = main.PendingAction(
            session_id=other_session,
            title="Another note",
            content="Keep other session",
        )
        response = client.delete(f"/api/v1/sessions/{SESSION_ID}/conversation")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"cleared": True})
        self.assertNotIn(session_id, main.conversations)
        self.assertIn(other_session, main.conversations)
        self.assertNotIn(context_id, main.contexts)
        self.assertNotIn(action_id, main.actions)
        self.assertIn(other_action_id, main.actions)

    def test_note_requires_approval_and_execution_is_idempotent(self) -> None:
        planned = client.post(
            "/api/v1/agent/plan",
            json={"session_id": SESSION_ID, "title": "Summary", "content": "Key takeaway"},
        )
        action_id = planned.json()["action_id"]

        blocked = client.post(
            "/api/v1/tools/execute",
            json={"action_id": action_id, "approval_id": SESSION_ID},
        )
        self.assertEqual(blocked.status_code, 403)
        self.assertEqual(main.notes, [])

        approved = client.post(
            "/api/v1/approvals",
            json={"action_id": action_id, "decision": "approve"},
        )
        approval_id = approved.json()["approval_id"]
        approval_retry = client.post(
            "/api/v1/approvals",
            json={"action_id": action_id, "decision": "approve"},
        )
        executed = client.post(
            "/api/v1/tools/execute",
            json={"action_id": action_id, "approval_id": approval_id},
        )
        repeated = client.post(
            "/api/v1/tools/execute",
            json={"action_id": action_id, "approval_id": approval_id},
        )
        wrong_token = client.post(
            "/api/v1/tools/execute",
            json={"action_id": action_id, "approval_id": SESSION_ID},
        )

        self.assertEqual(approved.json()["status"], "approved")
        self.assertEqual(approval_retry.json()["approval_id"], approval_id)
        self.assertEqual(executed.status_code, 200)
        self.assertEqual(executed.json(), repeated.json())
        self.assertEqual(wrong_token.status_code, 403)
        self.assertEqual(len(main.notes), 1)

    def test_rejected_action_cannot_execute(self) -> None:
        planned = client.post(
            "/api/v1/agent/plan",
            json={"session_id": SESSION_ID, "title": "Summary", "content": "Key takeaway"},
        )
        action_id = planned.json()["action_id"]
        rejected = client.post(
            "/api/v1/approvals",
            json={"action_id": action_id, "decision": "reject"},
        )

        execution = client.post(
            "/api/v1/tools/execute",
            json={"action_id": action_id, "approval_id": SESSION_ID},
        )

        self.assertEqual(rejected.json()["status"], "rejected")
        self.assertEqual(execution.status_code, 403)
        self.assertEqual(main.notes, [])


if __name__ == "__main__":
    unittest.main()
