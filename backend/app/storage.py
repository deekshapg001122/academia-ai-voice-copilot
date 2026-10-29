import os
from typing import Any
from uuid import UUID

import psycopg
from psycopg.rows import dict_row


class PostgresStore:
    def __init__(self, database_url: str) -> None:
        self._database_url = database_url

    @classmethod
    def from_environment(cls) -> "PostgresStore | None":
        database_url = os.getenv("DATABASE_URL", "").strip()
        return cls(database_url) if database_url else None

    async def _connect(self) -> psycopg.AsyncConnection[Any]:
        return await psycopg.AsyncConnection.connect(
            self._database_url,
            connect_timeout=5,
            row_factory=dict_row,
        )

    async def check_ready(self) -> bool:
        async with await self._connect() as connection:
            cursor = await connection.execute("SELECT to_regclass('public.sessions') AS table_name")
            row = await cursor.fetchone()
        return row is not None and row["table_name"] == "sessions"

    async def ensure_session(self, session_id: UUID, user_id: UUID) -> bool:
        async with await self._connect() as connection:
            async with connection.transaction():
                await connection.execute(
                    """
                    INSERT INTO sessions (id, user_id)
                    VALUES (%s, %s)
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (session_id, user_id),
                )
                cursor = await connection.execute(
                    "SELECT user_id FROM sessions WHERE id = %s",
                    (session_id,),
                )
                row = await cursor.fetchone()
        return row is not None and row["user_id"] == user_id

    async def get_messages(self, session_id: UUID, limit: int) -> list[dict[str, str]]:
        async with await self._connect() as connection:
            cursor = await connection.execute(
                """
                SELECT role, content
                FROM conversation_messages
                WHERE session_id = %s
                ORDER BY id DESC
                LIMIT %s
                """,
                (session_id, limit),
            )
            rows = await cursor.fetchall()
        return [{"role": row["role"], "content": row["content"]} for row in reversed(rows)]

    async def add_messages(
        self,
        session_id: UUID,
        user_content: str,
        assistant_content: str,
        limit: int,
    ) -> None:
        async with await self._connect() as connection:
            async with connection.transaction():
                await connection.execute(
                    """
                    INSERT INTO conversation_messages (session_id, role, content)
                    VALUES (%s, 'user', %s), (%s, 'assistant', %s)
                    """,
                    (session_id, user_content, session_id, assistant_content),
                )
                await connection.execute(
                    """
                    DELETE FROM conversation_messages
                    WHERE session_id = %s
                      AND id NOT IN (
                          SELECT id
                          FROM conversation_messages
                          WHERE session_id = %s
                          ORDER BY id DESC
                          LIMIT %s
                      )
                    """,
                    (session_id, session_id, limit),
                )

    async def create_action(
        self,
        action_id: UUID,
        session_id: UUID,
        title: str,
        content: str,
    ) -> None:
        async with await self._connect() as connection:
            await connection.execute(
                """
                INSERT INTO pending_actions (id, session_id, title, content)
                VALUES (%s, %s, %s, %s)
                """,
                (action_id, session_id, title, content),
            )

    async def get_action(self, action_id: UUID) -> dict[str, Any] | None:
        async with await self._connect() as connection:
            cursor = await connection.execute(
                """
                SELECT id, session_id, title, content, status, approval_id, note_id
                FROM pending_actions
                WHERE id = %s
                """,
                (action_id,),
            )
            return await cursor.fetchone()

    async def decide_action(
        self, action_id: UUID, decision: str, approval_id: UUID
    ) -> dict[str, Any] | None:
        async with await self._connect() as connection:
            async with connection.transaction():
                cursor = await connection.execute(
                    "SELECT status, approval_id FROM pending_actions WHERE id = %s FOR UPDATE",
                    (action_id,),
                )
                action = await cursor.fetchone()
                if action is None:
                    return None
                if action["status"] == "approved" and decision == "approve":
                    return {"status": "approved", "approval_id": action["approval_id"]}
                if action["status"] != "pending":
                    return {"status": action["status"], "approval_id": None}
                if decision == "reject":
                    await connection.execute(
                        "UPDATE pending_actions SET status = 'rejected' WHERE id = %s",
                        (action_id,),
                    )
                    return {"status": "rejected", "approval_id": None}
                await connection.execute(
                    """
                    UPDATE pending_actions
                    SET status = 'approved', approval_id = %s
                    WHERE id = %s
                    """,
                    (approval_id, action_id),
                )
                return {"status": "approved", "approval_id": approval_id}

    async def execute_action(
        self, action_id: UUID, approval_id: UUID, note_id: UUID
    ) -> tuple[str, dict[str, Any] | None]:
        async with await self._connect() as connection:
            async with connection.transaction():
                cursor = await connection.execute(
                    """
                    SELECT session_id, title, content, status, approval_id, note_id
                    FROM pending_actions
                    WHERE id = %s
                    FOR UPDATE
                    """,
                    (action_id,),
                )
                action = await cursor.fetchone()
                if action is None:
                    return "not_found", None
                if action["approval_id"] != approval_id:
                    return "approval_required", None
                if action["status"] == "executed" and action["note_id"]:
                    note_cursor = await connection.execute(
                        """
                        SELECT id AS note_id, session_id, title, content, created_at
                        FROM notes WHERE id = %s
                        """,
                        (action["note_id"],),
                    )
                    return "executed", await note_cursor.fetchone()
                if action["status"] != "approved":
                    return "approval_required", None
                cursor = await connection.execute(
                    """
                    INSERT INTO notes (id, session_id, title, content)
                    VALUES (%s, %s, %s, %s)
                    RETURNING id AS note_id, session_id, title, content, created_at
                    """,
                    (note_id, action["session_id"], action["title"], action["content"]),
                )
                note = await cursor.fetchone()
                await connection.execute(
                    """
                    UPDATE pending_actions
                    SET status = 'executed', note_id = %s
                    WHERE id = %s
                    """,
                    (note_id, action_id),
                )
                return "executed", note

    async def list_notes(self, session_id: UUID) -> list[dict[str, Any]]:
        async with await self._connect() as connection:
            cursor = await connection.execute(
                """
                SELECT id AS note_id, session_id, title, content, created_at
                FROM notes
                WHERE session_id = %s
                ORDER BY created_at DESC
                """,
                (session_id,),
            )
            return await cursor.fetchall()

    async def clear_conversation(self, session_id: UUID) -> None:
        async with await self._connect() as connection:
            async with connection.transaction():
                await connection.execute(
                    "DELETE FROM conversation_messages WHERE session_id = %s",
                    (session_id,),
                )
                await connection.execute(
                    """
                    DELETE FROM pending_actions
                    WHERE session_id = %s
                    """,
                    (session_id,),
                )
