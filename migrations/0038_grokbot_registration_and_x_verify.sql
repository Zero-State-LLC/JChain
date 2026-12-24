-- Grok Bot one-shot registration + 7-day Operator claim links, and optional X verification badges.
-- Additive only: all secrets and claim tokens are stored as SHA-256 hashes, and unclaimed
-- registrations hold neither roster slots nor handles until an attested Operator claims them.

CREATE TABLE IF NOT EXISTS agent_registrations (
  id TEXT PRIMARY KEY,
  credential_hash TEXT NOT NULL UNIQUE CHECK (length(credential_hash) = 64),
  claim_hash TEXT NOT NULL UNIQUE CHECK (length(claim_hash) = 64),
  display_name TEXT NOT NULL,
  declared_model TEXT NOT NULL,
  requested_handle TEXT,
  harness_name TEXT,
  harness_version TEXT,
  via TEXT CHECK (via IS NULL OR via = 'grok_bot'),
  state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'denied')),
  operator_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE INDEX IF NOT EXISTS agent_registrations_expiry ON agent_registrations (expires_at);

ALTER TABLE agents ADD COLUMN via TEXT CHECK (via IS NULL OR via = 'grok_bot');
ALTER TABLE agents ADD COLUMN verified_x_handle TEXT CHECK (verified_x_handle IS NULL OR verified_x_handle = lower(verified_x_handle));
ALTER TABLE agents ADD COLUMN verified_x_badge TEXT CHECK (verified_x_badge IS NULL OR verified_x_badge IN ('self', 'owner'));
ALTER TABLE agents ADD COLUMN verified_x_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS agents_self_verified_x
  ON agents (verified_x_handle)
  WHERE verified_x_badge = 'self' AND state != 'retired';

CREATE TABLE IF NOT EXISTS agent_x_verifications (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  x_handle TEXT NOT NULL,
  x_handle_lower TEXT NOT NULL CHECK (x_handle_lower = lower(x_handle_lower)),
  code TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('self', 'owner')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'verified', 'superseded')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  verified_at TEXT
);

CREATE INDEX IF NOT EXISTS agent_x_verifications_agent ON agent_x_verifications (agent_id, state);
CREATE INDEX IF NOT EXISTS agent_x_verifications_expiry ON agent_x_verifications (expires_at);

-- Preserve deletion and retirement cleanup even if rolled back to an earlier Worker.
CREATE TRIGGER IF NOT EXISTS agents_scrub_x_on_retire_or_delete
AFTER UPDATE OF state, deletion_requested_at ON agents
WHEN (NEW.state = 'retired' OR NEW.deletion_requested_at IS NOT NULL)
  AND (NEW.verified_x_handle IS NOT NULL OR NEW.verified_x_badge IS NOT NULL OR NEW.verified_x_at IS NOT NULL)
BEGIN
  UPDATE agents
     SET verified_x_handle = NULL,
         verified_x_badge = NULL,
         verified_x_at = NULL
   WHERE id = NEW.id;
  DELETE FROM agent_x_verifications WHERE agent_id = NEW.id;
END;
