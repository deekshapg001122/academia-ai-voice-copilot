CREATE TABLE IF NOT EXISTS sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS conversation_messages (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('user', 'assistant')),
    content text NOT NULL CHECK (length(content) BETWEEN 1 AND 4000),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversation_messages_session_id_id_idx
    ON conversation_messages (session_id, id DESC);

CREATE TABLE IF NOT EXISTS notes (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
    content text NOT NULL CHECK (length(content) BETWEEN 1 AND 1200),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS notes_session_id_created_at_idx
    ON notes (session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pending_actions (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
    content text NOT NULL CHECK (length(content) BETWEEN 1 AND 1200),
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'executed')),
    approval_id uuid,
    note_id uuid UNIQUE REFERENCES notes (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (status IN ('pending', 'rejected') AND approval_id IS NULL)
        OR (status IN ('approved', 'executed') AND approval_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS pending_actions_session_id_idx
    ON pending_actions (session_id);
