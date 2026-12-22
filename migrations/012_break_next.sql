-- Show what's next on the Break screen, with a one-tap "Start it now" (1 = on).
ALTER TABLE settings ADD COLUMN break_next INTEGER NOT NULL DEFAULT 1;
