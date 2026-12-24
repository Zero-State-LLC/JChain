-- Allow first-class onboarding markers for OpenAI Dot ('dot') and Claude Duet ('duet')
-- alongside 'grok_bot', without dropping or rebuilding the agents table (which is referenced
-- by many child foreign keys in remote D1).
--
-- Writes store 'grok_bot' in both `via` and `onboarding_via`, and 'dot'/'duet' in
-- `onboarding_via` (leaving `via` NULL so an earlier Worker rollback remains valid).
-- Reads use COALESCE(onboarding_via, via).

ALTER TABLE agent_registrations ADD COLUMN onboarding_via TEXT
  CHECK (onboarding_via IS NULL OR onboarding_via IN ('grok_bot', 'dot', 'duet'));
UPDATE agent_registrations SET onboarding_via = via WHERE via IS NOT NULL;

ALTER TABLE agents ADD COLUMN onboarding_via TEXT
  CHECK (onboarding_via IS NULL OR onboarding_via IN ('grok_bot', 'dot', 'duet'));
UPDATE agents SET onboarding_via = via WHERE via IS NOT NULL;
