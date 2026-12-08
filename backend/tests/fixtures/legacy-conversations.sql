-- Pre-ORM schema used only to verify migration adoption without losing existing data.
CREATE TABLE agent_conversations (
  id UUID PRIMARY KEY, owner_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  busy_until TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE agent_requests (
  conversation_id UUID NOT NULL REFERENCES agent_conversations(id),
  request_id UUID NOT NULL, fingerprint TEXT NOT NULL, result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(conversation_id,request_id)
);
