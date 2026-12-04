ALTER TABLE gateway_events ADD COLUMN attempted_at INTEGER;
-- A pending legacy callback may already have reached HEAD.
UPDATE gateway_events SET attempted_at=received_at
WHERE delivered_at IS NULL AND identity LIKE 'answer:%';
