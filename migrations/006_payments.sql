-- Money received from the payment provider. An order is paid when it has a row here.
CREATE TABLE payments (
  -- The provider's id of the message. It sends a message again if it is not sure that we got it.
  event_id     text        PRIMARY KEY,
  order_id     uuid        NOT NULL REFERENCES orders (id),
  amount_paise integer     NOT NULL CHECK (amount_paise > 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_by_order ON payments (order_id);
