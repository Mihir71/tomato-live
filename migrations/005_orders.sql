-- One list for both tables below, so neither can hold a status that does not exist.
CREATE TYPE order_status AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');

-- Money is stored in whole paise, because decimals such as 0.1 cannot be added exactly.
CREATE TABLE orders (
  id            uuid             PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   uuid             NOT NULL REFERENCES users (id),
  restaurant_id uuid             NOT NULL REFERENCES restaurants (id),
  -- Empty until a rider has accepted the order.
  rider_id      uuid             REFERENCES riders (id),
  status        order_status     NOT NULL DEFAULT 'PLACED',
  total_paise   integer          NOT NULL CHECK (total_paise > 0),
  drop_lat      double precision NOT NULL CHECK (drop_lat BETWEEN -90 AND 90),
  drop_lng      double precision NOT NULL CHECK (drop_lng BETWEEN -180 AND 180),
  created_at    timestamptz      NOT NULL DEFAULT now(),
  -- The customer's key for this order, and a fingerprint of what they asked for.
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  -- However many times a request is repeated, a key can make only one order.
  UNIQUE (customer_id, idempotency_key)
);

CREATE TABLE order_items (
  order_id    uuid    NOT NULL REFERENCES orders (id),
  line_number integer NOT NULL,
  name        text    NOT NULL,
  price_paise integer NOT NULL CHECK (price_paise > 0),
  quantity    integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, line_number)
);

-- One row for every status an order has had: who changed it and when.
CREATE TABLE order_events (
  id         bigint       GENERATED ALWAYS AS IDENTITY,
  order_id   uuid         NOT NULL REFERENCES orders (id),
  status     order_status NOT NULL,
  actor_id   uuid         NOT NULL REFERENCES users (id),
  created_at timestamptz  NOT NULL DEFAULT now(),
  -- The order comes first, so the history of one order is found quickly and in sequence.
  PRIMARY KEY (order_id, id)
);
