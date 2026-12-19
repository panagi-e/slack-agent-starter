-- PR follows (src/pr-follow-fire.ts reconcileFollows): when the sweep last asked GitHub whether this
-- PR is merged or closed. The webhook can miss a close; the sweep catches it, oldest-checked first.
ALTER TABLE pr_follows ADD COLUMN checked_at INTEGER;
