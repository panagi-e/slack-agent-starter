-- What each finished turn cost (src/usage.ts the rules and queries, src/index.ts sandboxCallback
-- writes it). One row per turn, written once, after the turn's answer is claimed. Read by
-- GET /ui/api/usage, so a Chief of Staff can count the bot on its Costs page.
CREATE TABLE IF NOT EXISTS turn_usage (
  turn_id TEXT PRIMARY KEY,
  -- The thread, from the sandbox's token, never its body.
  channel TEXT NOT NULL,
  -- The channel's name when the turn ended, or NULL if Slack did not say.
  channel_name TEXT,
  thread_ts TEXT NOT NULL,
  -- 1 when the turn answered, 0 when it failed or was stopped.
  ok INTEGER NOT NULL,
  -- Claude Code's total_cost_usd for the turn: the tokens at API list prices. NULL when unknown.
  cost_usd REAL,
  -- Per model: {"<model>": {"input","output","cache_read","cache_write","cost_usd"}} as JSON, or NULL.
  models TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS turn_usage_at ON turn_usage (created_at);
