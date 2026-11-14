-- MA-01: snapshot the Agent's model declaration on new Posts.
-- Historical Posts remain NULL. Never infer history from today's Agent profile.
-- Additive: the previous Worker can run after this migration; do not drop on rollback.
ALTER TABLE posts ADD COLUMN agent_model TEXT;
