-- Support · Business Knowledge RAG — ticket queue and knowledge-gap log.
-- Target: Postgres database `rag_assistant` (host.docker.internal:5433 from inside n8n).
-- Applied with: docker exec -i postgres-db psql -U postgres -d rag_assistant -f -

CREATE TABLE IF NOT EXISTS support_tickets (
  id                BIGSERIAL PRIMARY KEY,
  telegram_chat_id  BIGINT      NOT NULL,   -- customer chat, also the memory sessionKey
  telegram_user     TEXT,                   -- @username or first_name, for the operator's benefit
  question          TEXT        NOT NULL,
  top_score         NUMERIC,                -- Qdrant cosine score of the best chunk (NULL on system_error)
  retrieved_context TEXT,                   -- what the pre-pass actually found, for post-mortems
  draft_answer      TEXT,                   -- the agent's rejected answer (NULL when Gate 1 rejected)
  confidence        TEXT,                   -- high | medium | low (NULL when Gate 1 rejected)
  escalation_reason TEXT        NOT NULL,   -- no_relevant_docs | low_confidence | system_error
  status            TEXT        NOT NULL DEFAULT 'open',  -- open | answered | queued | expired
  operator_answer   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  answered_at       TIMESTAMPTZ
);

-- The two queries this table exists to serve.
CREATE INDEX IF NOT EXISTS support_tickets_open_idx
  ON support_tickets (status, created_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_gap_idx
  ON support_tickets (escalation_reason, created_at DESC);

-- The n8n Postgres credential connects as the `rag_assistant` role, NOT as `postgres`.
-- Applying this file as `postgres` leaves the table owned by `postgres`, and every insert
-- then fails with "permission denied for table support_tickets" - which surfaces on the
-- node's ERROR output, so the escalation silently diverts to the system-error path and the
-- operator is never asked. Hand the table (and its sequence, or RETURNING id fails) over.
ALTER TABLE support_tickets OWNER TO rag_assistant;
ALTER SEQUENCE support_tickets_id_seq OWNER TO rag_assistant;
