-- First, because it locks orders. Placing an order also locks orders first and users second. With the same sequence
-- here, a busy running copy of the app and this migration can never wait for each other.
CREATE INDEX orders_by_restaurant ON orders (restaurant_id);

-- Accounts from the sign-up page. The defaults fit all accounts that existed before.
ALTER TABLE users
  -- Restaurants and riders who signed up work only with each other, never with test users. See orders_to_dispatch.
  ADD COLUMN signed_up          boolean NOT NULL DEFAULT false,
  -- The public name of a restaurant or a rider who signed up.
  ADD COLUMN name               text,
  -- Nobody can log in while one of these is true. The first counts only on a server that can send emails.
  ADD COLUMN waits_for_email    boolean NOT NULL DEFAULT false,
  ADD COLUMN waits_for_approval boolean NOT NULL DEFAULT false;

-- Stays small, because test users are not in it.
CREATE INDEX users_who_signed_up ON users (created_at) WHERE signed_up;

-- Links we sent by email. Only a hash is saved, so a stolen database holds no link that works.
CREATE TABLE email_links (
  user_id    uuid        NOT NULL REFERENCES users (id),
  purpose    text        NOT NULL CHECK (purpose IN ('confirm', 'reset')),
  token_hash text        NOT NULL UNIQUE,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  -- A new link replaces the old one, so this table cannot grow with every request.
  PRIMARY KEY (user_id, purpose)
);

-- A list of {"name", "price_paise"}. A menu is always read and replaced as a whole. Test restaurants have none.
ALTER TABLE restaurants ADD COLUMN menu jsonb NOT NULL DEFAULT '[]';

-- For restaurants who signed up, the search for a rider ends two hours after the food was ready.
-- Often no such rider is online, and the worker would look for one again and again, forever.
CREATE VIEW ended_searches AS
SELECT orders.id
FROM orders JOIN users ON users.id = orders.restaurant_id
WHERE orders.status = 'READY' AND orders.rider_id IS NULL AND users.signed_up
  AND NOT EXISTS (
    SELECT FROM order_events
    WHERE order_events.order_id = orders.id AND order_events.status = 'READY'
      AND order_events.created_at > now() - interval '2 hours'
  );

-- Orders that need a rider. An order whose search has ended stays while it has an open offer,
-- because the worker must still close that offer to give the rider the place back.
CREATE VIEW orders_to_dispatch AS
SELECT orders.id, orders.restaurant_id, orders.drop_lat, orders.drop_lng, orders.created_at, users.signed_up
FROM orders JOIN users ON users.id = orders.restaurant_id
WHERE orders.status = 'READY' AND orders.rider_id IS NULL
  AND (
    NOT EXISTS (SELECT FROM ended_searches WHERE ended_searches.id = orders.id)
    OR EXISTS (SELECT FROM offers WHERE offers.order_id = orders.id AND offers.status = 'PENDING')
  );
