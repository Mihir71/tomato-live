CREATE TYPE offer_status AS ENUM ('PENDING', 'ACCEPTED', 'EXPIRED', 'WITHDRAWN', 'COMPLETED');

-- An order offered to a rider. While an offer is open (PENDING or ACCEPTED), it takes one of the rider's places:
-- riders.load is always the number of the rider's open offers.
CREATE TABLE offers (
  id         uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid         NOT NULL REFERENCES orders (id),
  rider_id   uuid         NOT NULL REFERENCES riders (id),
  status     offer_status NOT NULL DEFAULT 'PENDING',
  expires_at timestamptz  NOT NULL
);

-- The last guard: even a bug in our code cannot give one order to two riders.
CREATE UNIQUE INDEX offers_one_open_per_order ON offers (order_id) WHERE status IN ('PENDING', 'ACCEPTED');

CREATE INDEX offers_by_order ON offers (order_id, rider_id);
CREATE INDEX offers_pending_by_rider ON offers (rider_id) WHERE status = 'PENDING';

-- Orders still looking for a rider. This index stays small, because assigned orders leave it.
CREATE INDEX orders_without_rider ON orders (created_at) WHERE status = 'READY' AND rider_id IS NULL;

-- Offers an order to the first rider who has a free place. Returns false if nobody has one, or if the order
-- no longer needs a rider. It runs inside Postgres, because then all steps need only one trip from the app:
-- locks are held very briefly, and a busy app does not wait between the steps.
CREATE FUNCTION make_offer(offered_order uuid, nearby_riders uuid[], seconds_to_accept integer) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  candidate uuid;
BEGIN
  -- Two workers may have the same order. The second waits here, and then sees what the first one did.
  PERFORM FROM orders WHERE id = offered_order FOR UPDATE;
  PERFORM FROM orders WHERE id = offered_order AND status = 'READY'
    AND NOT EXISTS (SELECT FROM offers WHERE order_id = offered_order AND status IN ('PENDING', 'ACCEPTED'));
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Nearest first. Riders who already ignored this order go to the back, so everyone is asked once before anyone is asked again.
  FOR candidate IN
    SELECT riders.id
    FROM unnest(nearby_riders) WITH ORDINALITY AS nearby (rider_id, distance_rank)
    JOIN riders ON riders.id = nearby.rider_id
    WHERE riders.load < riders.capacity
    ORDER BY (SELECT count(*) FROM offers WHERE order_id = offered_order AND offers.rider_id = riders.id), distance_rank
  LOOP
    -- Checks and takes the place in one step, so two orders can never take the same last place.
    UPDATE riders SET load = load + 1 WHERE id = candidate AND load < capacity;
    IF FOUND THEN
      INSERT INTO offers (order_id, rider_id, expires_at)
      VALUES (offered_order, candidate, clock_timestamp() + make_interval(secs => seconds_to_accept));
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;
