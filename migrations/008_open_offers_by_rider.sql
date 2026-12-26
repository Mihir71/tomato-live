-- The new index below also answers what this one did.
-- Dropped first, because it needs the strongest lock. The other way round, a busy running copy of the app and
-- this migration could wait for each other, and Postgres would cancel the migration.
DROP INDEX offers_pending_by_rider;

-- Finds what a rider is carrying or being asked now. Finished offers are left out, so this index stays small.
CREATE INDEX offers_open_by_rider ON offers (rider_id) WHERE status IN ('PENDING', 'ACCEPTED');
