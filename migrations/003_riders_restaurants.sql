CREATE TABLE riders (
  id       uuid    PRIMARY KEY REFERENCES users (id),
  -- How many orders the rider can carry at once, and how many places are taken now.
  capacity integer NOT NULL CHECK (capacity > 0),
  load     integer NOT NULL DEFAULT 0,
  -- The last guard: even a bug in our code cannot give a rider too many orders.
  CONSTRAINT riders_load_within_capacity CHECK (load BETWEEN 0 AND capacity)
);

CREATE TABLE restaurants (
  id  uuid             PRIMARY KEY REFERENCES users (id),
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180)
);
