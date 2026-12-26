# Tomato Live

The backend of a food delivery service. When food is ready, it finds the nearest free rider within seconds, and customers follow their order live with an arrival time.

- **Try it:** https://mihir71.github.io/tomato-live-web/ is a page where you order dinner, follow the rider on a map, and try to break the server ([its code](https://github.com/Mihir71/tomato-live-web)). You can also sign up there as a customer, a restaurant or a rider
- **Live app:** https://tomato-live-45aq.onrender.com, which opens the same page
- **API documentation:** https://tomato-live-45aq.onrender.com/docs
- **How it works and why:** [ARCHITECTURE.md](ARCHITECTURE.md)

The live app runs on a free server that sleeps when nobody uses it. The first request can then take about a minute.

## What it does

| Requirement | Status | Where |
|---|---|---|
| M1 Login and roles, input checks, one error format | Done | `src/auth`, `src/shared/errors.ts` |
| M2 Order status rules, safe repeated order creation | Done | `src/orders` |
| M3 Rider positions, offline after 60 seconds of silence | Done | `src/riders` |
| M4 Dispatch to the nearest free rider, 30 seconds to accept | Done | `src/dispatch` |
| M5 Live tracking with an arrival time | Done | `src/tracking` |
| M6 Signed payment webhook | Done | `src/payments` |
| M7 AI support and delay reasons | Done | `src/support` |
| G1 Tests for dispatch races | Done | `tests/dispatch.test.ts` |
| G2 Simulator | Done | `scripts/simulate.ts` |
| Bonus: rate limiting | Done | `src/shared/rate-limit.ts` |
| Bonus: two orders on one route to one rider | Done | `src/dispatch/shared-route.ts` |
| Extra: accounts for customers, restaurants and riders, with email links and approval | Done. Emails need a key for the email service | `src/auth` |
| Extra: menus, and lists of your own orders | Done | `src/restaurants`, `src/orders` |
| Bonus: surge-aware assignment | Done, as a rule for sharing routes: when more orders wait than riders are empty, longer detours are allowed | `src/dispatch/shared-route.ts` |

## Test accounts

`POST /api/auth/login` returns a token. In `/docs`, click **Authorize** and paste it.

| Role | Email |
|---|---|
| Customer | `customer@tomato.test` |
| Restaurant | `restaurant@tomato.test` |
| Rider | `rider@tomato.test` |
| Admin | `admin@tomato.test` |
| Restaurant with a menu, for customers of the page | `kitchen@tomato.test` |
| Rider for restaurants who signed up | `scooter@tomato.test` |

Password on the live app: `Tomato@Air@1`. On your own computer it is `DEMO_PASSWORD` in `.env`.

### Play all four sides

The page gives every browser tab its own login. So open it in four tabs:

1. Sign up as a customer, or log in as `customer@tomato.test`, and order at Tomato Kitchen.
2. Log in as `kitchen@tomato.test`, accept the order and say when the food is ready.
3. Log in as `scooter@tomato.test`, switch on "Take orders", accept the offer and deliver it.
4. Log in as `admin@tomato.test` to approve restaurants and riders who signed up.

**Test users and people who signed up never mix.** Riders who signed up get only orders of restaurants who signed up, and riders from `POST /api/eval/actors` only those of test restaurants. So nobody on the page can take an order out of an automatic test.

## Run it on your computer

You need [Node.js](https://nodejs.org) 22.18 or newer and [Docker](https://www.docker.com).

```bash
git clone https://github.com/Mihir71/tomato-live.git
cd tomato-live
cp .env.example .env
docker compose up -d --wait
npm ci
npm run dev
```

Open http://localhost:3000/docs. The app creates its database tables when it starts.

| Command | What it does |
|---|---|
| `npm run dev` | Starts the app and restarts it after every change |
| `npm run build`, then `npm start` | Builds the app and runs it like on the server |
| `npm test` | Runs all tests against the real Postgres and Redis from Docker |
| `npm run simulate` | Plays a busy evening against the running app |
| `npm run pay -- <order id> <amount>` | Acts as the payment provider and pays an order |

## Settings

All settings are environment variables. The app checks them when it starts and stops if one is wrong. [.env.example](.env.example) has working values for your computer.

| Name | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | Yes | Address of Postgres |
| `REDIS_URL` | Yes | Address of Redis |
| `JWT_SECRET` | Yes | Signs the login tokens, at least 32 characters |
| `PAYMENT_WEBHOOK_SECRET` | Yes | Shared with the payment provider, at least 16 characters |
| `PORT` | No | 3000 if not set |
| `EVAL_ENABLED` | No | `true` turns on `POST /api/eval/actors`, which creates test users and gives their tokens to anyone, without a login, and `POST /api/eval/pay`, which pays an order with pretend money. A real service must leave it off |
| `DEMO_PASSWORD` | No | Creates the six test accounts with this password |
| `WEB_URL` | No | Address of the demo page. `/` then opens it, and browsers let that page call the API |
| `EMAIL_API_KEY`, `EMAIL_SENDER` | No | API key and sender address from [Brevo](https://www.brevo.com). They work only together with `WEB_URL`. Without them the app sends no emails, and nobody has to confirm an address |
| `GEMINI_API_KEY` | No | Key for Google Gemini. Without it, support answers without AI |

## API

Everything is described in `/docs`. The most important addresses:

| Address | Who | What |
|---|---|---|
| `POST /api/auth/login` | Everyone | Get a token |
| `POST /api/auth/signup` | Everyone | Create an account for a customer, a restaurant or a rider |
| `POST /api/auth/confirm-email` | Everyone with the link | Confirm an email address |
| `POST /api/auth/forgot-password`, then `/reset-password` | Everyone | Choose a new password |
| `GET /api/admin/accounts` | Admin | List restaurants and riders who wait for approval |
| `POST /api/admin/accounts/:id/approve` | Admin | Let one of them log in |
| `GET /api/restaurants` | Everyone | List restaurants who signed up, with their menus |
| `PUT /api/restaurants/:id/menu` | The restaurant | Replace the menu |
| `GET /api/orders` | Customer, restaurant, rider | List your own orders. Riders see the ones they are delivering |
| `POST /api/orders` | Customer | Place an order, with an `Idempotency-Key` header |
| `GET /api/orders/:id` | People of the order, admin | Read an order |
| `POST /api/orders/:id/status` | Depends on the status | Move an order on, or cancel it |
| `GET /api/orders/:id/track` | People of the order, admin | Follow an order live |
| `POST /api/riders/:id/location` | Rider | Send the current position, every 5 seconds |
| `GET /api/riders/:id/offers` | Rider | See open offers |
| `POST /api/riders/:id/offers/:offerId/accept` | Rider | Accept an offer |
| `POST /api/payments/webhook` | Payment provider | Report a payment, signed |
| `POST /api/support/ask` | People of the order, admin | Ask where an order is, or why it is late |
| `GET /api/support/delays` | Admin | List late orders with their reasons |
| `POST /api/eval/actors` | Test tools | Create test users |
| `POST /api/eval/pay` | Customer of the order | Pay with pretend money, through the real signed webhook |

Amounts are in rupees. The API answers every error in this format:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "An order that is PLACED cannot become READY" } }
```

### A new order

`POST /api/orders`, with any unique text as `Idempotency-Key`:

```json
{
  "restaurant_id": "<id of a restaurant>",
  "items": [{ "name": "Dosa", "price": 90, "quantity": 2 }],
  "drop": { "lat": 12.98, "lng": 77.6 }
}
```

The answer holds the order's `id`, `status` and `total`. `POST /api/eval/actors` returns ids and tokens of new restaurants, customers and riders to try this with.

The restaurant can accept the order only after it is paid. On your own computer, `npm run pay -- <order id> <total>` does that. For another server, set `API_URL` and that server's `PAYMENT_WEBHOOK_SECRET`.

### Live tracking

`GET /api/orders/:id/track` is a stream of [server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events). Every message holds the full picture, so a client that reconnects has missed nothing important. The stream ends after `DELIVERED` or `CANCELLED`. If it ends earlier, connect again.

The `EventSource` built into browsers cannot send the token, so use `fetch` or a library that can send headers.

```bash
curl -N -H "Authorization: Bearer <token>" http://localhost:3000/api/orders/<order id>/track
```

```
data: {"order_id":"…","status":"PICKED_UP","rider_id":"…","rider_location":{"lat":12.97,"lng":77.59,"seen_at":"…"},"eta":{"seconds":520,"quality":"live"}}
```

### Support

`POST /api/support/ask`:

```json
{ "order_id": "<order id>", "question": "Why is it late?" }
```

## Tests and simulator

GitHub runs the same tests as `npm test` on every push, and only a version that passes goes live.

`npm run simulate` creates riders, restaurants and customers, moves the riders, and takes every order from the first request to the delivery, while its customer follows it live. It stops with an error if an order has two riders, a rider has too many orders, or an order is not delivered. The size can be changed:

| Variable | Normal value |
|---|---|
| `RIDERS` | 100 |
| `ORDERS` | 200 |
| `ORDER_SECONDS`, the time in which all orders arrive | 120 |
| `API_URL` | `http://localhost:3000` |

One run against the live app on 25 December 2026, with 100 riders and 300 orders in 2 minutes, each order followed live:

| Result | |
|---|---|
| Orders delivered | 300 of 300 |
| Failed requests | 0 |
| Orders with two riders, or riders with too many orders | 0 |
| A rider saw the order | half within 1.4 seconds, 95% within 2.1 |
| The customer saw the pickup | half within 0.1 seconds, 95% within 0.6 |

## Known limits

- Test restaurants have no menu, so the prices of their orders come from the request. At restaurants who signed up, name and price must match the menu.
- If no rider takes an order of a restaurant who signed up within 2 hours after the food is ready, the search ends. Only an admin can then cancel the order.
- Signing up says if an email already has an account. Without that, people would wait for an email that never comes.
- Names of restaurants are public. An admin can approve accounts, but not block them later.
- Refunds are calculated and shown as `refund_due`, but no money is sent.
- Distances are straight lines, and arrival times use one average speed for every rider.
- The arrival time does not include the stop at the other customer when a rider carries two orders.
- An order that a rider has accepted is never given to another rider, even if that rider goes offline. Until pickup, an admin can cancel it.
- A login token is valid for 7 days and cannot be cancelled earlier, not even with a new password.
- The free AI plan is small, so all users together get 7 AI answers per minute. After that, support answers from the same data without AI.

## AI usage log

I used an AI coding assistant in this project, including for:

- **Research:** how delivery companies assign riders
- **Web page:** design and code
- **Tests:** writing and running them
- **Reviews:** looking for mistakes before going online

## More

- [ARCHITECTURE.md](ARCHITECTURE.md): how the parts work together, and why they were built this way
