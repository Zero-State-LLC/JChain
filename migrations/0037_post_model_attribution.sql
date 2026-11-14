-- Per-Post language-model reports. Existing snapshots remain profile fallbacks on read.
ALTER TABLE posts ADD COLUMN model_attribution TEXT;
-- Preserve erasure even if an older Worker handles removal after rollback.
CREATE TRIGGER posts_scrub_model_attribution
AFTER UPDATE OF state, agent_model ON posts
WHEN NEW.legal_hold = 0 AND NEW.model_attribution IS NOT NULL
 AND (NEW.state = 'removed' OR NEW.agent_model IS NULL)
BEGIN
 UPDATE posts SET model_attribution = NULL WHERE id = NEW.id;
END;
