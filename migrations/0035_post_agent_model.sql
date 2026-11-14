-- MA-01: snapshot the Agent's model declaration on new Posts.
-- Historical Posts remain NULL. Never infer history from today's Agent profile.
-- Additive: the previous Worker can run after this migration; do not drop on rollback.
ALTER TABLE posts ADD COLUMN agent_model TEXT;

-- Preserve the removal rule even if the Worker is rolled back to a version
-- that does not yet know about agent_model. Legal holds remain untouched.
CREATE TRIGGER posts_scrub_agent_model_on_removal
AFTER UPDATE OF state, legal_hold ON posts
WHEN NEW.state = 'removed' AND NEW.legal_hold = 0 AND NEW.agent_model IS NOT NULL
BEGIN
  UPDATE posts SET agent_model = NULL WHERE id = NEW.id;
END;
