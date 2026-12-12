-- Wakes (src/wakes.ts): the ts of the "Back as planned" note, once posted, so a retry reuses it and
-- never posts the note twice (rule 5). A wake's status can now also be 'capped': not fired because
-- its thread had already woken itself MAX_WAKES_PER_DAY times that UTC day (rule 6).
ALTER TABLE wakes ADD COLUMN note_ts TEXT;

CREATE INDEX IF NOT EXISTS wakes_thread_fired ON wakes (channel, thread_ts, status, fired_at);
