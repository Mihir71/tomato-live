-- First, because it locks orders. Placing an order also locks orders first and users second. With the same sequence
-- here, a busy running copy of the app and this migration can never wait for each other.
CREATE INDEX orders_by_restaurant ON orders (restaurant_id, created_at);

-- Accounts from the sign-up page. The defaults fit all accounts that existed before.
ALTER TABLE users
  -- Restaurants and riders who signed up work only with each other, never with test users. See orders_to_dispatch.
  ADD COLUMN signed_up          boolean NOT NULL DEFAULT false,
  -- The public name of a restaurant or a rider who signed up.
  ADD COLUMN name               text,
  -- Nobody can log in while one of these is true.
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

-- The menu of a restaurant who signed up. Money is in whole paise, as in orders.
CREATE TABLE dishes (
  restaurant_id uuid    NOT NULL REFERENCES restaurants (id),
  line_number   integer NOT NULL,
  name          text    NOT NULL,
  price_paise   integer NOT NULL CHECK (price_paise > 0),
  PRIMARY KEY (restaurant_id, line_number),
  UNIQUE (restaurant_id, name)
);

-- Orders that need a rider. For restaurants who signed up, the search ends two hours after the order was placed.
-- Often no such rider is online, and forgotten orders would pile up and slow down everyone else's.
-- An order with an open offer stays until that offer has ended, because the offer still takes a rider's place.
CREATE VIEW orders_to_dispatch AS
SELECT orders.id, orders.restaurant_id, orders.drop_lat, orders.drop_lng, orders.created_at, users.signed_up
FROM orders JOIN users ON users.id = orders.restaurant_id
WHERE orders.status = 'READY' AND orders.rider_id IS NULL
  AND (
    NOT users.signed_up
    OR orders.created_at > now() - interval '2 hours'
    OR EXISTS (SELECT FROM offers WHERE offers.order_id = orders.id AND offers.status = 'PENDING')
  );
