CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS gateway_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT NOT NULL UNIQUE,
  data TEXT NOT NULL, received_at INTEGER NOT NULL,
  delivered_at INTEGER, delivery_error TEXT, attempted_at INTEGER
);
CREATE INDEX IF NOT EXISTS gateway_events_pending ON gateway_events(delivered_at, sequence);
CREATE TABLE IF NOT EXISTS gateway_effects (
  id TEXT PRIMARY KEY, operation TEXT NOT NULL, arguments TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('attempted','complete')),
  result TEXT
);
