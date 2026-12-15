-- Generic legacy failures did not establish whether HEAD performed the work.
UPDATE gateway_events SET attempted_at=COALESCE(attempted_at,delivered_at,received_at),
  delivered_at=NULL,delivery_error='unresolved'
WHERE delivery_error='Head rejected admitted event';
-- Build the partial index without rewriting legacy event bytes.
-- SQLite retains an existing index's rank expression. Replace the pre-reset
-- index once, without rewriting legacy event bytes.
DROP INDEX IF EXISTS gateway_events_recovery;
CREATE INDEX IF NOT EXISTS gateway_events_recovery_v2 ON gateway_events(({rank}), sequence)
WHERE delivered_at IS NULL AND ({rank}) IS NOT NULL;
