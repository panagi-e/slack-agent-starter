-- One-off wakes a thread sets for itself: "come back in 2 hours and check the deploy"
-- (src/wakes.ts the rules, src/wake-store.ts the queries, src/wake-fire.ts the sweep).
CREATE TABLE IF NOT EXISTS wakes (
  -- 10 lower-case letters and digits.
  id TEXT PRIMARY KEY,
  -- The thread that set it, taken from the sandbox's token, never its body. Only it is woken.
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  -- The Worker's own address, so a wake started by the Cron Trigger knows where the sandbox reports.
  origin TEXT NOT NULL,
  -- What Claude wrote for its future self.
  note TEXT NOT NULL,
  -- Who was talking to the bot when it set the wake (a Slack user id).
  created_by TEXT,
  due_at INTEGER NOT NULL,
  -- 'pending', 'fired', 'cancelled', 'failed' or 'capped' (0006, src/wakes.ts rule 6).
  status TEXT NOT NULL DEFAULT 'pending',
  -- Tries that failed before the thread took the wake; three and it is 'failed'.
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  fired_at INTEGER
);

CREATE INDEX IF NOT EXISTS wakes_due ON wakes (status, due_at);
CREATE INDEX IF NOT EXISTS wakes_thread ON wakes (channel, thread_ts, status);
