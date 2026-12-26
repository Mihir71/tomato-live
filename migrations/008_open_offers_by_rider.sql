-- Finds what a rider is carrying or being asked now. Finished offers are left out, so this index stays small.
CREATE INDEX offers_open_by_rider ON offers (rider_id) WHERE status IN ('PENDING', 'ACCEPTED');

-- The new index also answers what this one did.
DROP INDEX offers_pending_by_rider;
