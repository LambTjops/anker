-- Stuck → "Skip for now" sends the stuck step behind the task's other open steps (1 = on).
ALTER TABLE settings ADD COLUMN skip_defers INTEGER NOT NULL DEFAULT 1;
