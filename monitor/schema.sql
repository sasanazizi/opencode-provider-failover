CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  install_id TEXT NOT NULL,
  plugin_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  error_type TEXT NOT NULL,
  switches INTEGER NOT NULL DEFAULT 0,
  chain_advances INTEGER NOT NULL DEFAULT 0,
  failed_requests INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  steps INTEGER NOT NULL DEFAULT 0,
  tokens_input INTEGER NOT NULL DEFAULT 0,
  tokens_output INTEGER NOT NULL DEFAULT 0,
  tokens_reasoning INTEGER NOT NULL DEFAULT 0,
  tokens_cache_read INTEGER NOT NULL DEFAULT 0,
  tokens_cache_write INTEGER NOT NULL DEFAULT 0,
  actual_cost REAL NOT NULL DEFAULT 0,
  primary_equivalent_cost REAL NOT NULL DEFAULT 0,
  delta_cost REAL NOT NULL DEFAULT 0,
  provider_reported_cost REAL NOT NULL DEFAULT 0,
  unknown_cost_steps INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_received_at
  ON telemetry_events(received_at);
CREATE INDEX IF NOT EXISTS idx_telemetry_events_install
  ON telemetry_events(install_id);
