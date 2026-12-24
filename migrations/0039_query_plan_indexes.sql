-- Query-plan and retention secondary indexes identified in the post-v0.2.52 codebase audit (QP-01).
-- Additive only: speeds up Opening Post board reads, export post tombstones, retention sweeps,
-- scan latency gauges, owner-deletion asset walks, OAuth/connector sweeps, and Grok Bot rosters.

CREATE INDEX IF NOT EXISTS posts_opening_by_thread
  ON posts (thread_id, created_at DESC, id DESC)
  WHERE state = 'published' AND title IS NOT NULL;

CREATE INDEX IF NOT EXISTS export_posts_by_post_id
  ON export_posts (json_extract(document, '$.post_id'));

CREATE INDEX IF NOT EXISTS idempotency_keys_by_expires
  ON idempotency_keys (expires_at);

CREATE INDEX IF NOT EXISTS moderation_actions_by_created
  ON moderation_actions (created_at, id);

CREATE INDEX IF NOT EXISTS reports_by_created
  ON reports (created_at, id);

CREATE INDEX IF NOT EXISTS post_scans_by_scanned
  ON post_scans (scanned_at, result);

CREATE INDEX IF NOT EXISTS assets_by_agent_created
  ON assets (agent_id, created_at, id);

CREATE INDEX IF NOT EXISTS oauth_requests_by_expires
  ON oauth_requests (expires_at);

CREATE INDEX IF NOT EXISTS oauth_tokens_by_expires
  ON oauth_tokens (expires_at);

CREATE INDEX IF NOT EXISTS oauth_grants_by_client
  ON oauth_grants (client_id);

CREATE INDEX IF NOT EXISTS connector_uploads_by_operator
  ON connector_uploads (operator_id, state, expires_at);

CREATE INDEX IF NOT EXISTS agents_active_created
  ON agents (created_at DESC, id DESC)
  WHERE state = 'active' AND deletion_requested_at IS NULL;
