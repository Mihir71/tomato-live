# Architecture

Tomato Live is one Node.js application with clear modules, one Postgres database and one Redis server. One rule explains most decisions:

> **Postgres holds the truth. Redis only makes things fast.** Everything in Redis may be lost at any moment, and no order is lost with it.

## Overview

```mermaid
flowchart LR
  people[Customers, restaurants,<br/>riders, admins]
  provider[Payment provider]

  subgraph app[One application]
    direction TB
    api[HTTP API]
    tracker[Live tracking]
    worker[Dispatch worker]
    support[Support]
  end

  postgres[(Postgres:<br/>orders, offers, payments)]
  redis[(Redis:<br/>positions, queue,<br/>messages, counters)]
  gemini[Google Gemini]
  email[Email service]

  people <--> app
  provider -- signed webhook --> app
  app <--> postgres
  app <--> redis
  app -- support questions --> gemini
  app -- links for accounts --> email
```

| Module | Job |
|---|---|
| `src/auth` | Accounts, login, tokens and roles |
| `src/restaurants` | Menus |
| `src/orders` | Creating orders and changing their status |
| `src/payments` | The signed payment webhook |
| `src/riders` | Rider positions and the search for the nearest riders |
| `src/dispatch` | The queue, the worker and the offers |
| `src/tracking` | Live streams and arrival times |
| `src/support` | Answers about orders, and delay reasons |
| `src/eval` | Creates test users, only when switched on |
| `src/shared` | Database connections, errors and rate limits |

**Technology:** TypeScript on Node.js 22, Fastify, Zod, Postgres 17 and Redis. Database queries are plain SQL. Zod checks every request, and the same definitions produce the API documentation.

## Data

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o| restaurants : "is a"
  users ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  users ||--o{ email_links : "confirms with"
  riders |o--o{ orders : delivers
  orders ||--|{ order_items : contains
  orders ||--|{ order_events : "has a history of"
  orders ||--o{ payments : "is paid by"
  orders ||--o{ offers : "is offered in"
  riders ||--o{ offers : receives
```

| Table | What to know |
|---|---|
| `users` | The role is customer, restaurant, rider or admin. `signed_up` is true for people who created their own account |
| `email_links` | At most one open link of each kind for each user, and only as a hash |
| `riders` | `load` can never be below 0 or above `capacity` |
| `restaurants` | A position on the map, and the menu of restaurants who signed up |
| `orders` | One order for each customer and idempotency key |
| `order_items` | Name, price and quantity as ordered |
| `order_events` | One row for every status an order has had: who and when |
| `payments` | One row for each successful payment, even if its event arrives many times |
| `offers` | At most one open offer for each order |

Money is stored in whole paise, because decimals such as 0.1 cannot be added exactly. The API uses rupees.

## Life of an order

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant, only if paid
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer, restaurant, admin
  ACCEPTED --> CANCELLED: restaurant, admin
  READY --> CANCELLED: admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

- **Every change locks the order first.** A second change waits, then sees the new status and gets error 409 if it is no longer allowed.
- **Creating an order twice is safe.** The database allows each idempotency key once per customer. Of 50 equal requests at the same moment, one saves the order and the others return it. The same key with a different order gives error 422.
- **Payments:** the signature covers the exact bytes of the message and is valid for 5 minutes. An event that arrives again is not saved again. The amount must equal the total of the order. A paid order stays `PLACED` until the restaurant accepts it.

## Accounts

```mermaid
flowchart LR
  signup[Sign up] --> email{Can the server<br/>send emails?}
  email -- yes --> link[Open the link<br/>in the email]
  email -- no --> role
  link --> role{Restaurant<br/>or rider?}
  role -- yes --> admin[An admin approves]
  role -- no --> login[Log in]
  admin --> login
```

- **Only the login gives a token, so only the login checks these steps.** Someone who has not finished them has no token, and no other route has to know about them.
- **Links:** a link holds 32 random bytes, and the database holds only their SHA-256 hash. It works once: using it deletes it in the same statement that changes the account. A link to confirm works for a day, a link for a new password for an hour. Each user gets at most one email of each kind in 5 minutes.
- **A forgotten password** gets the same answer whether or not the account exists. The email is sent after the answer, so the time of the answer reveals nothing either.
- **Without an email service** the application still works: nobody has to confirm, and a forgotten password cannot be changed.

### Two worlds

The live server is open for automatic tests, and people can sign up on it at the same time. They must not disturb each other. So orders of restaurants who signed up go only to riders who signed up, and orders of test restaurants only to test riders. Dispatch, surges and the search for waiting orders all count only their own world. One view in the database, `orders_to_dispatch`, says which orders need a rider and which world they belong to.

There is one difference between the two. Someone who tries the page often leaves an order behind, and the worker would look for a rider forever. So for restaurants who signed up, the search ends 2 hours after the food was ready. An offer that is still open then runs out normally.

### Menus

The customer's app sends the name and price of every item. For restaurants who signed up, each must be on the menu at that price, or the order gets error 422. The check is in the same transaction as the order, after the check for a repeated request. So a customer who repeats an order gets it back, even if the menu has changed meanwhile.

## Dispatch

This is the heart of the system. When a restaurant marks an order as `READY`, the request only saves the status and puts the order in the queue. The worker does the rest in the background.

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant A as API
  participant Q as Redis
  participant W as Worker
  participant P as Postgres
  participant D as Rider

  R->>A: order is READY
  A->>P: save the status
  A->>Q: put the order in the queue
  A-->>R: done
  W->>Q: which orders are due?
  W->>Q: online riders nearby, nearest first
  W->>P: make_offer(order, riders)
  P-->>P: lock order, take a free place, save offer
  D->>A: see my offers
  D->>A: accept
  A->>P: lock order, check offer and time, assign rider
  Note over W,P: No answer in 30 seconds: free the place and ask the next rider
```

### Why an order never gets two riders

1. **Redis only suggests riders.** Postgres decides.
2. **Every step locks the order's row.** Making, accepting, expiring and withdrawing an offer can never happen at the same time for one order.
3. **A place is checked and taken in one step:** `UPDATE riders SET load = load + 1 WHERE id = <rider> AND load < capacity`. Two orders cannot both take a rider's last place.
4. **The database refuses mistakes.** A unique index allows one open offer per order, and a check keeps `load` within `capacity`. Even a bug in the code could not save a second open offer or an overloaded rider.

An offer takes one of the rider's places from the moment it is made. So a rider never sees an offer that they have no place for.

**Accepting too late** gives error 409, even if the worker has not handled the timeout yet. The clock of the database decides, so all copies of the application agree. Accepting the same offer twice is harmless.

**Locks never wait for each other in a circle,** because the order is always locked before a rider, and only one rider at a time.

### Two orders on one route, and surges

The nearest rider is normally asked first. There is one exception: a rider within 2 km of the restaurant who is about to pick up exactly one other order, if both orders fit on one route. The other order can be accepted already, or offered to this rider and still open.

They fit if delivering both is at most **1 km** longer than delivering only the farther one. The rider always collects both orders first. We compare every sequence of the two restaurants, and then of the two customers, in straight lines.

**In a surge the limit is 3 km.** A surge means that within 10 km of this restaurant, more orders are waiting than there are riders without an order. Then some riders must carry two orders anyway, so it is better to pair orders that go roughly the same way.

This only changes who is asked first. `make_offer` still takes the locks and checks for a free place, so the rules above stay the same, even if the rider picks up the food at this very moment. A rider who ignored the order goes to the back, like everyone else.

### The queue

The queue is a sorted set in Redis: the order's id, and when to look at it next. It holds each order at most once. The worker handles up to 20 orders at the same time.

- Before working on an order, the worker moves it 10 seconds into the future. If the application crashes, the order simply comes up again.
- While a rider is online, the worker looks in Postgres every 30 seconds for ready orders without a rider and adds the missing ones. So even an emptied queue loses nothing.
- Looking at an order twice does no harm. That is why several copies of the application can run at the same time.
- If nobody is free within 10 km, the order is tried again after 10 seconds, or sooner when a delivery or a cancellation frees a place.
- Riders who already ignored an order are asked again only after everyone else nearby.

## Rider positions

Riders send a position every 5 seconds. Only the latest one matters, so positions go to Redis and never to Postgres. Redis finds the nearest riders with `GEOSEARCH`.

A second sorted set holds when each rider was last seen. Whoever has been silent for 60 seconds is offline, and is removed when a search meets them.

By our estimate, a city with 50,000 orders a day has about 4,200 riders, at 12 orders each. One position every 5 seconds makes about 840 per second. We tested this on a laptop for 12 seconds at each speed, with nothing but positions:

| Processor | Positions per second | 95% saved within |
|---|---|---|
| One core | 840 | 7 ms |
| A tenth of a core, like the free live server | 60 (300 riders) | 253 ms |
| A tenth of a core | 100 (500 riders) | 1.6 seconds |

So one core can save the positions of such a city, but the free server cannot. This says nothing about the rest of the system: the largest full test had 100 riders and 300 orders. [What would change for a bigger city](#what-would-change-for-a-bigger-city) lists what we expect to become too slow first.

## Live tracking

```mermaid
flowchart LR
  change[Status change] --> postgres[(Postgres)]
  change -- order id --> pubsub{{Redis Pub/Sub}}
  position[Rider position] -- position --> pubsub
  pubsub --> copyA[Application copy A]
  pubsub --> copyB[Application copy B]
  copyA --> streamA[Customers connected to A]
  copyB --> streamB[Customers connected to B]
```

- **Server-sent events instead of WebSocket:** news travels in one direction only, and this is ordinary HTTP.
- **Every message is the full picture.** A client that missed one has nothing to repair.
- **Failed news is announced again.** If Redis or Postgres fails at the moment of a change, the application remembers the order and tries again.
- **Slow clients** skip messages, so they cannot fill the memory.
- **Every 5 seconds** the message is repeated. This keeps the connection open and shows when a rider has gone silent.

**Arrival time:** the straight-line distance × 1.4, at 20 km/h, plus 2 minutes for the handover. Before a rider has accepted, it adds 5 minutes to find one, and 15 minutes of cooking if the food is not ready. These numbers are estimates. Each time is marked `rough` (no rider yet), `live`, or `stale` (the rider has been silent for 15 seconds). If nobody knows where the rider is, there is no arrival time at all. A stop at another customer on the way is not included.

## Support

A question is answered in five steps:

1. Check that the person belongs to the order. Strangers are refused before any AI is involved.
2. Turn the order's data into finished, true sentences, for example "It should arrive in about 9 minutes."
3. The AI can get these sentences only through two tools, one for the status and one for the delay, and it must call at least one. The tools have no parameters, so it cannot ask for another order.
4. The AI picks the sentences that fit the question.
5. Check the answer. It may hold only these sentences and polite words from a fixed list. If the AI thinks the question is about something else, it may say so, and we add all the facts.

If the answer has any other word, or the AI fails or needs more than 6 seconds, the customer gets the same facts without AI. So a wrong status cannot be invented, whatever the question says.

We send no names, ids, tokens or positions to the AI. The question itself is sent as the customer wrote it.

**Delay reasons are rules, not AI.** Every order has six steps with a time limit, which is our own estimate. The reason is the step that is furthest over its limit. There is one exception: when the search for a rider has ended, support always says that no rider was found.

| Step | Late after |
|---|---|
| Customer pays | 5 minutes |
| Restaurant accepts | 5 minutes |
| Kitchen cooks | 20 minutes |
| A rider accepts | 5 minutes |
| Rider picks up | 15 minutes |
| Ride to the customer | 30 minutes |

## Security

- Passwords are stored as scrypt hashes. A wrong email and a wrong password get the same answer. That an email is not confirmed is told only to someone with the right password.
- Nobody can sign up as an admin. The list of accounts for approval shows names, but no email addresses, because the password of the test admin is public.
- Every route that needs a login checks the role first, and then whether the person belongs to the order.
- Unexpected errors are logged, and the caller only reads "Something went wrong".
- The live demo is open on purpose, so that it can be tested. `POST /api/eval/actors` gives customer, restaurant and rider tokens to anyone, and `POST /api/eval/pay` lets a customer pay their own order with pretend money. The server signs that payment itself, so the secret never reaches a browser. The README lists test accounts, and one is an admin, who can read every order and cancel it until pickup. A real service must never set `EVAL_ENABLED` or `DEMO_PASSWORD`.
- Secrets are environment variables and never in the repository.

| Limit per minute | |
|---|---|
| Logins from one internet address, and the same for sign-ups, forgotten passwords and used links | 10 each |
| Lists of restaurants from one internet address | 60 |
| Lists of orders of one person. Visitors share the test accounts | 300 |
| Menu changes of one restaurant | 20 |
| Calls to create test users from one internet address | 30 |
| New orders of one customer | 300 |
| Positions of one rider | 120 |
| Support questions of one person | 20 |
| AI answers for all users together, and for one person | 7 and 5 |

The AI limit is this low because Google's free plan refused us after 8 questions in half a minute. Payments, status changes, accepted offers and tracking have no limit, because refusing one could harm a real order.

## When something fails

| Failure | What happens |
|---|---|
| Redis loses all data | Positions return within 5 seconds, and waiting orders within about 30 |
| Redis is down | Orders and status changes still work. Positions get error 503, and dispatch waits. Nobody is rate limited |
| Postgres is down | Requests that need it fail, and nothing is half saved. The worker tries again |
| The application crashes during dispatch | The order comes up again after 10 seconds |
| A rider accepts an order and disappears | The order stays with this rider. Its arrival time is marked `stale`, and can disappear once the rider is offline. The order appears in the list of late orders when its step is over the limit. An admin can cancel it until pickup |
| The AI is slow, down or wrong | The customer gets the same facts without AI |
| The email service is down | The account exists. The next login sends a new link |
| A new version goes live | The old one finishes its running requests, and live streams end. The customer's app has to connect again |

## Deployment

- **Application and Redis:** Render. **Postgres:** Neon.
- GitHub builds the application and runs all tests on every push. Render puts a version live only after they pass.
- Database changes are numbered SQL files in `migrations/`. They run when the application starts, protected by a lock, so two copies cannot run them at once.
- The free Postgres has to sleep to stay within its monthly hours. So nothing asks it for anything while no rider is online and nobody uses the app.

## Decisions and their price

| Decision | Why | Price |
|---|---|---|
| One application instead of several services | Simple to run and to understand, and the modules are already separated | All parts share one processor |
| Locks and rules in Postgres instead of locks in Redis | The lock and the change belong together. After a crash, Postgres releases the lock, and nothing is half saved | Every offer needs a trip to Postgres |
| An own small queue instead of a library | The library we tried used too much of the tiny server while idle | We test the code ourselves |
| Offer to the nearest rider at once, instead of collecting orders and planning them together | An order gets a rider within seconds | Total distance is not the shortest possible, although [orders on one route](#two-orders-on-one-route-and-surges) are paired |
| Riders ask for their offers instead of being told | Simple, and nothing is lost when a rider's connection breaks | Every question is a query in Postgres, and an offer is seen only at the next question |
| An accepted order stays with its rider | Two riders can never be on their way for one order | A person has to step in if the rider disappears |
| The AI may only pick from our finished sentences | It cannot invent a fact about an order | Answers sound stiff, and the AI can pick a true sentence that does not fit the question |
| Search by straight line | Fast, and needs no map service | A rider across a river looks near |
| Tokens are checked without the database | No extra query on every request | A token cannot be cancelled before its 7 days are over, not even with a new password |
| Two worlds in one database instead of a second server | One free server and one database are enough | Every search for riders has to compare one more column |
| One rate counter per minute | One trip to Redis, shared by all copies | A double burst is possible when the minute changes |

## What would change for a bigger city

1. **Send offers to riders.** If 4,200 riders ask every 2 seconds, like in our simulator, that is 2,100 queries per second in Postgres. A live stream, like the one for customers, would remove most of them.
2. **More copies of the application.** This works today, see [The queue](#the-queue), and it shares out the requests and streams. But every copy still receives every rider's position, so tracking by rider (point 4) is needed too.
3. **The worker as its own process,** so busy requests and dispatch do not slow each other down.
4. **Tracking by rider.** Today, each position is compared with all followed orders, so the work grows with riders × orders. An index by rider would remove this comparison.
5. **An index for the list of late orders.** It took about 140 ms on a laptop with 200,000 orders, which is only four days of such a city.
6. **Two ways out when a rider disappears:** give an order that is not picked up yet to the next rider, and warn the staff about one that is.
7. **Real road distances and learned cooking times** for better arrival times.
