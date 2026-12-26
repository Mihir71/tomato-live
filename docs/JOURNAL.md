# Journal

What we built, why, what broke and what we learned. Only things that really happened.

## 22 Dec 2026: Part 0, steps 1-2

**Built:** Node updated to 22.24.0. TypeScript + Fastify project that builds and starts. No routes yet.

**Decisions**
- TypeScript instead of Java: Render's free server has 0.1 CPU and 512 MB, and Node starts faster and uses less memory.
- `app.ts` builds the app and `server.ts` opens the port, so tests can use the app without a real server.
- Node runs `.ts` files directly in development, so no extra tool is needed.

**Problems found in review**
- A type imported without `type` passed the build but crashed the dev server. Fixed with `verbatimModuleSyntax`.
- A blank `PORT` starts the app on a random port. Not fixed yet: edge case 38, step 4.

**Learned:** a passing build does not prove the app runs. Check both.

## 22 Dec 2026: Part 0, step 3

**Built:** Docker Compose file for Postgres 17 and Redis 7, each with a health check.

**Decisions**
- Local Redis saves nothing to disk, like Render's free Redis, so we notice early if our code depends on it.
- Both ports are open only to this computer.

**Broke:** Postgres could not start because another project's Postgres already used port 5432. We left that one running and moved ours to 5433.

**Learned:** Postgres kept its data after a restart and Redis lost everything. That is why orders live in Postgres and Redis holds only what we can rebuild.

## 23 Dec 2026: Part 0, step 4

**Built:** settings checked at startup, one error format, `/health`, `/docs`, and the first 16 tests.

**Decisions**
- Zod schemas do three jobs: check the request, shape the response and describe the API in `/docs`.
- An unexpected crash returns only "Something went wrong". The real reason goes to the log, because it may hold private details.
- Settings errors name the setting but never print its value, because later settings are secrets.

**Fixed:** a blank `PORT` used to start the app on a random port. Now the app refuses to start and says why (edge case 38).

## 23 Dec 2026: Part 0, step 5

**Built:** Postgres pool, migration runner, `users` table, Redis connection and clean shutdown. 28 tests.

**Decisions**
- Migrations run at startup, in one transaction and behind a lock, so two copies starting together are safe.
- We wrote about 20 lines for migrations instead of adding a library, because it is easy to explain.
- At shutdown we drop the Redis connection without waiting for a reply.

**Mistakes found in review**
- Startup waited forever if Redis accepted the connection but never answered. We had only tested a refused connection.
- The first fix was a hand-made timer that worked only at startup. The library's own `socketTimeout` is shorter and also works while running.
- The log for a dropped Postgres connection included the database address and a connection key. Now it has only the reason.

**Learned:** "refused" and "silent" are different failures, so test both. Check the library's options before writing your own fix.

## 23 Dec 2026: Part 0, step 6

**Built:** Dockerfile (292 MB image, not run as administrator) and a load test at 0.1 CPU and 512 MB.

**Measured on the laptop.** Temporary routes did similar work to the real ones: 80% rider pings to Redis, 20% order transactions in Postgres. 95% of requests were faster than:

| Requests per second | With request logs | Without |
|---|---|---|
| 60 | 317 ms | 86 ms |
| 80 | 2319 ms | 1023 ms |
| 100 | 1072 ms | 662 ms |
| 130 | 4898 ms, 3 failed | 3205 ms, 0 failed |

An earlier run at 200 per second had 27 failures out of 2000. Memory stayed near 41 MB. Startup took 9.4 seconds.

**Decision:** request logs are off. Errors are still logged.

**Limits of this test:** one short run of each version, so the numbers are rough (80 looked worse than 100). Render's CPU may be slower than the laptop's, and there is no login check or dispatch work yet. Repeat it live and after Part 5.

**Learned:** CPU is the limit, not memory.

## 23 Dec 2026: Part 0, step 7

**Built:** GitHub runs the build, all the tests and the Docker build on every push.

**Decision:** it starts the databases from the same `docker-compose.yml` as the laptop, so both test against the same setup.

## 23 Dec 2026: Part 0, step 8

**Built:** the app is live at https://tomato-live-45aq.onrender.com, with Neon Postgres and Render Redis, all in Singapore and all on free plans.

**Decisions**
- Neon stays at its smallest size, 0.25. That gives 400 awake hours a month, so the database must be allowed to sleep.
- Render deploys only after the automatic tests pass.

**Measured live**, `/health` only, 8 seconds at each speed, from a laptop in India. None failed.

| Requests per second | Half were faster than | 95% were faster than |
|---|---|---|
| 5 | 66 ms | 77 ms |
| 25 | 66 ms | 188 ms |
| 50 | 109 ms | 402 ms |
| 100 | 254 ms | 591 ms |

`/health` uses no database, so real routes will be slower. Measure again after Part 5.

**Learned:** the first live start took about 11 seconds, close to the 9.4 seconds measured on the laptop with the same limits.

## Part 1, step 1: tokens and roles (23 Dec)

**Built:** signed login tokens (`src/auth.ts`), a role check that any route can use, the `JWT_SECRET` setting and the `admin` role.

**Why this way:** a token carries the user id and role, so checking it needs no database call. The cost is that a token cannot be cancelled before its 7 days are over.

**Mistake found:** the first migration allowed only three roles, but the brief has four. Migration 001 had already run on the live database, so the fix is a new migration, not an edit of the old one.

**Learned:**
- 401 means "we do not know who you are". 403 means "we know you, but you may not do this".
- The accepted signing method must be fixed. Without that line, a token signed with our secret but another method (HS512) was accepted.
- A test that expects "refused" can pass for the wrong reason. So one test first proves that a correct handmade token is accepted.

## Part 1, step 2: test users for the graders

**Built:** `POST /api/eval/actors`, the `riders` and `restaurants` tables, the `EVAL_ENABLED` switch, and `inTransaction`, which saves several changes together or not at all.

**Why this way:**
- One insert per role, however many users are asked for. 3,000 users took about 0.15 seconds on the laptop. One query per user would mean 3,000 trips to Neon.
- Restaurants stand exactly at the `near` point, because the answer has no place for their position and the nearest rider must be predictable.
- The endpoint gives tokens to anyone, so it is off unless `EVAL_ENABLED` is true.

**Mistake made and fixed:** a flag in `inTransaction` looked unnecessary, so it was removed to keep the code short. A test with exact timing then showed that a dying connection could go back to the pool and break the next request. The flag is back, and a test now protects it.

**Learned:** the pool notices most dead connections by itself, but not one that dies at the moment of the ROLLBACK.

## Part 1, step 3: login (25 Dec)

**Built:** `POST /api/auth/login`, password hashing with Node's own scrypt, and four test accounts that are created at startup when `DEMO_PASSWORD` is set.

**Why this way:**
- Only a salted hash is stored, so a stolen database does not reveal passwords.
- A wrong email and a wrong password give the same answer after the same slow work, so nobody can find out which emails exist.

**Mistakes found and fixed:**
- Login refused passwords above 200 characters, but the `DEMO_PASSWORD` setting did not. A longer one would have started the app and then failed every login. The limit protected nothing, so it was removed.
- The tests slowed from 7 to 41 seconds, because every test created its own database. Most tests now share one per file and empty it first: 5 seconds.

**Measured:** one password check takes about 0.08 seconds on the laptop and about 0.5 seconds in a container limited to 0.1 CPU. There, 20 logins at once all worked, but the slowest took 12.7 seconds. `/health` was mostly 2 to 4 ms during that time, at worst 584 ms.

## Part 2, step 1: create and read an order (25 Dec)

**Built:** `POST /api/orders`, `GET /api/orders/:id`, and the tables for orders, their items and their history.

**Why this way:**
- Money is stored in whole paise. Computers cannot hold decimals like 0.1 exactly, so 0.1 + 0.2 is not quite 0.3. All 1,000,000 prices from 0.01 to 10,000 rupees were checked and convert exactly.
- The server calculates the total. A total sent by the customer is ignored.
- The order, its items and its first history row are saved in one transaction.
- Item prices come from the request, because the brief has no menu. A real app would read them from the restaurant's menu.

**Mistakes found and fixed:**
- The orders table refused an unknown status, but the history table did not. Both now share one list.
- Answers were checked against the limits for new orders. Lowering a limit later would have made old orders unreadable.
- Some names did not say rupees or paise, which invites a mistake of 100 times.

**Measured:** one order took about 11 ms on the laptop, and 300 orders over 3 seconds all succeeded.

## Part 2, step 2: no duplicate orders (25 Dec)

**Built:** `POST /api/orders` needs an `Idempotency-Key` header. Repeating a request with the same key returns the same order.

**Why this way:**
- The database has a unique rule on customer + key. When 50 equal requests arrive at once, one saves the order and the others wait for it, then read it. Checking first and saving later in our own code would leave a gap between the two.
- The key is stored in the order's own row, so the two can never be saved apart, and a failed order does not use up its key.
- A fingerprint (SHA-256) of the order is saved too. The same key with a different order gets 422.

**Mistake found and fixed:** the code was broken on purpose in three ways to check the tests. One break was not noticed: looking up a key without checking whose it is, which could show a customer someone else's order. The code was right, but no test protected it. Now one does.

**Measured:** 20 rounds of 50 equal requests at once made exactly 20 orders, 1,000 requests in 2.2 seconds on the laptop.

## Part 2, step 3: status changes (25 Dec)

**Built:** `POST /api/orders/:id/status`. An order moves only PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, one step at a time.

**Why this way:**
- One small table in the code says, for each new status, which status it may follow and who may set it. There is no long chain of ifs.
- The order's row is locked while it changes. A second change waits, then sees the new status and gets 409.
- The status and its history row are saved in one transaction.

**Checked:** all 24 combinations of old and new status; only the four legal ones work. Removing the lock, the person check or the step check on purpose makes a test fail each time.

## Part 2, steps 4 and 5: cancelling and safe shutdown (25 Dec)

**Built:** cancelling through the status endpoint, and a shutdown that always ends.

**Why this way:**
- Cancelling is one more row in the table of legal steps. The same lock protects it, so when a customer cancels while the restaurant accepts, exactly one of them wins.
- At shutdown the app finishes the running requests and then simply exits. The system closes the database connections, so a frozen database cannot block it.
- If a request never finishes, the app stops after 20 seconds. Render kills it after 30.

**Mistakes found and fixed:**
- Clients keep connections open after an answer. If a request was running when the stop signal came, the app waited for that connection long after the request was done. Every busy deployment would have been slow.
- The first version of the time limit was switched off too early. With an idle app and a frozen Postgres, the app never stopped. An independent check in Linux found this; our own test covered only a running request.
- A stop signal during startup was ignored, because the app began listening for it too late.
- One test tried 120 combinations one after another and took 5 seconds. They now run together in 0.6 seconds.

**Measured:** 60 clients sent orders while the app was stopped, four times. All of the roughly 2,200 orders answered with 201 in each run were in the database. The app stopped in about 1 second.

## Part 3, step 1: is the payment message real? (25 Dec)

**Built:** `POST /api/payments/webhook` checks the signature of every message.

**Why this way:**
- The signature is calculated from the exact bytes that were sent. JSON that is read and written again can differ by a space, so the check runs on the raw body, before anything is parsed.
- The time is part of the signed text, and messages older than 5 minutes are refused. A copied message cannot be sent again later with a new time.
- Signatures are compared in constant time, so the response time gives no hint about how much of a guess was right.

**Checked:** the signature equals the one OpenSSL calculates. Weakening the check in four ways makes a test fail each time.

## Part 3, step 2: save each payment once (25 Dec)

**Built:** a genuine `payment.succeeded` message marks its order as paid. The order JSON now shows `paid`.

**Why this way:**
- The provider sends a message again when it is not sure we got it. The event id is the primary key of the table, so the database saves it only once, and we still answer 200 so the provider stops sending.
- An order is paid when it has a row in `payments`. There is no second "paid" flag that could disagree with it.
- The amount must equal the order's total exactly. If the database fails, the provider gets 500 and tries again later.

**Mistake found and fixed:** the new test setup used one value as both an id and a text, which Postgres refuses, so every test in the file failed. The deliberate breaks were run again after the fix, because a file that always fails proves nothing.

## Part 3, steps 3 to 5: accept only when paid, refunds due (25 Dec)

**Built:** a restaurant can accept only a paid order. The order JSON shows `refund_due`. `npm run pay` pretends to be the payment provider.

**Why this way:**
- `refund_due` is calculated from the saved payments every time an order is read. It does not matter whether the payment or the cancelling came first, so the two cannot race.
- A payment never changes the status. It only records money.
- There is no real payment company, so refunds are shown but not sent.

**Mistakes found and fixed in the review:**
- Genuine messages of another type, such as a failed payment with other data, got 400. A real provider would have sent them again and again. Our test used the data of a successful payment, so it did not notice.
- The first fix for that made the errors of a wrong payment message blame the wrong field. Now the type is looked at first, and a payment has only its own rules.

**Checked:** in a storm of 1,381 mixed requests over 300 orders, no unpaid order was accepted and every refund was right.

## Part 4, step 1: save rider positions (25 Dec)

**Built:** a rider sends a position to `POST /api/riders/:id/location`. Redis keeps only the latest position and its time.

**Why Redis:** by our estimate a big city sends about 840 positions a second, and each one is useless 5 seconds later. Postgres is kept for things we must not lose.

**Mistakes found and fixed in the review:**
- We gave up on Redis after 2 seconds, but the Redis library kept every failed command in memory, to send it later. In a long outage at big-city traffic, the app ran out of memory after about 2 minutes. Now a command fails at once while Redis is disconnected.
- Redis cannot store places close to the poles, so we lowered the latitude limit. The same rule also checked our answers, so an old order beyond the new limit gave a 500. Answers no longer use the limits for new orders.

**Learned:** when something we depend on is down, fail quickly and keep nothing waiting.

**Checked:** at 800 positions a second with Redis refused for 48 seconds, memory stayed flat at 27 MB.

## Part 4, steps 2 to 4: find the nearest riders (25 Dec)

**Built:** `findNearestRiders` returns all online riders in a radius, nearest first. Riders silent for 60 seconds are deleted before each search.

**How we chose:** five ways were measured with 4,200 riders online and 50,000 silent ones left behind.

| Way | Typical time |
|---|---|
| Lua script inside Redis | 1.4 ms |
| Delete silent riders, then Redis search (chosen) | 2.0 ms |
| Rebuild the rider list each time | 3.3 ms |
| Search, then check every rider's time | 18.7 ms |
| Load all riders and calculate in Node | 19.7 ms |

Lua saves 0.6 ms but adds a second language to explain. The distance is a straight line, not by road.

**Mistakes found and fixed in the review:**
- The position and its time were deleted in two separate commands. With two copies of the app, a returning rider could land between them and keep a position without a time, so they stayed online forever. Now both change together in one `multi()`.
- The first test for this passed with the old code too. The second caught it only 4 times out of 8. The third controls the timing and catches it every time.

**Speed check,** 512 MB, only position messages, one run of 12 seconds each on the laptop. Every message was saved:

| CPU | Positions per second | Half were faster than | 95% were faster than |
|---|---|---|---|
| 0.1 | 20 (100 riders) | 4 ms | 12 ms |
| 0.1 | 60 | 3 ms | 253 ms |
| 0.1 | 100 | 7 ms | 1597 ms |
| 1 | 840 (a big city, our estimate) | 3 ms | 7 ms |

**Learned:** a new test proves something only after it has failed on the broken code.

## Folders by feature (25 Dec)

**Changed:** all 20 source files were in one folder. Now each feature has its own: `auth`, `orders`, `payments`, `riders`, `eval`, and `shared` for what several of them use. Only file places, import lines and the path to `migrations` changed.

**Why now:** dispatch, tracking and support would add many more files.

**Left out:** layers such as controllers, services and repositories. For a project this small they add files without solving a problem.

## Part 5: dispatch (25 Dec)

**Built:** when an order is READY, a background worker offers it to the nearest online rider with a free place. The rider has 30 seconds, then the next rider is asked.

**How two riders for one order are prevented:**
1. Every change locks the order first, so two changes to one order happen one after the other.
2. Taking a rider's place checks and changes the number in one step: `load + 1` only where `load < capacity`.
3. A unique index allows one open offer per order, even if our code has a bug.

**Choices:**
- Redis only suggests who is near. Postgres decides who gets the order.
- The queue is one Redis sorted set: order id and the time to look at it next. We first used the BullMQ package. It worked, but used about 1.8% of a CPU while doing nothing, and the free server has only 10%.
- The queue may lose or repeat an order without harm: while a rider is online, the worker adds missing orders from Postgres every 30 seconds.
- The steps of an offer run in one Postgres function, so the app makes one trip instead of six or more.
- One radius of 10 km, nearest first. This gives the same result as starting small and widening, with less code.

**Mistakes found and fixed:**
- A forgotten order would have asked Postgres every 10 seconds forever and used up the free database hours. Now the worker does not ask while no rider is online.
- The simulator said that orders had two riders. The database said no. The simulator accepted the same offer twice when the app was slow, and counted the same rider twice.
- On an overloaded server, requests waited 10 seconds for a database connection and then failed. The limit is now 20 seconds, because a slow answer is better than a failed one.
- One test passed with broken code, because its offer had already expired before the worker looked. It has more time now.
- Remembering checked login tokens looked like a good idea, but a measurement showed no gain, so it was removed.

**Found by the review:**
- Orders were only put back in the queue at the start and after Redis reconnected. If the queue was emptied without a disconnect, or the connection failed just after READY was saved, the order waited until a restart. Now the worker checks every 30 seconds, for any reason. This also needed less code than before.
- A free place woke only the oldest order. If no rider could reach that one, the others waited 10 seconds. Now it wakes five.
- A database query without an answer waited forever, and dispatch with it. Now it fails after 10 seconds and the order is tried again.

**Simulator,** 100 riders and 300 orders in 2 minutes, app limited to 0.1 CPU and 512 MB on the laptop, four runs, two at a time: 300 of 300 delivered in all, no order with two riders, no rider above capacity, no failed requests. Half of the orders were seen by a rider within 1.5 to 2.7 seconds, 95% within 4 to 8.3 seconds. Earlier runs on a busier laptop took 15 to 25 seconds, so only a live run shows the real speed.

**Live check (25 Dec),** from the laptop against the free server:

| Run | Delivered | Half seen by a rider within | 95% within | Failed requests |
|---|---|---|---|---|
| 100 riders, 300 orders in 2 minutes | all | 1.2 s | 2.1 s | 3 |
| 100 riders, 150 orders in 1 minute | 150 of 150 | 1.5 s | 2.1 s | 2 |

No order had two riders and no rider was above capacity. The first run counted 301 delivered orders, probably because one order was still waiting from before, so the simulator now counts such orders separately. It also names failed requests now: in the second run both were connections the laptop could not open within 10 seconds. The first run did not show the reason.

**Known limit:** if ten or more riders become free at the same instant, some waiting orders get their offer up to 10 seconds later. No order is lost.

**Learned:** when a test tool reports a problem, check the tool too.

## Part 6: live tracking and ETA (25 Dec)

**Built:** `GET /api/orders/:id/track`, a stream of server-sent events. The people of an order see its status, the rider's position and the ETA change live.

**Choices:**
- Server-sent events, not WebSocket: news goes only one way, and it is normal HTTP.
- Every message holds the full picture. A client that reconnects or misses a message has nothing to repair.
- News travels through Redis channels, so it does not matter which copy of the app the customer is connected to.
- Positions never touch Postgres. A status change reads the order once, and the streams share the answer.
- A message is repeated every 5 seconds. This keeps the connection open and shows when a rider has gone silent.

**ETA rule:** straight line x 1.4 (roads bend), at 20 km/h, plus 2 minutes to hand over the food. Without a rider: plus 5 minutes to find one, and 15 minutes of cooking if the food is not ready. These are our estimates. `rough` means no rider yet, `live` means a fresh position, `stale` means 15 seconds or more of silence. Without any position there is no ETA.

**Mistakes found and fixed:**
- Two tests were missing: a late old position, or a slow database read, could have replaced newer news without any test noticing.
- The framework also answers HEAD requests for every GET address. For our stream it left the stream open until the order ended. HEAD is now switched off there.
- If Redis or Postgres failed at the exact moment of a change, a stream could keep showing the old status until a rider came online. Now the app remembers such orders and announces them again.
- The simulator did not notice streams that never ended, and it started its clock too late, so our first speed numbers were too good (0.8 instead of 2.3 seconds).
- A client that stopped reading could block closing the app. Now its connection is cut. The first fix forgot clients whose order was already delivered; the second review found that.
- After stopping a stream, the test client opened a spare connection, and closing the app waited for it. The tests use a simpler client now.
- The first version of the new test failed although the code was right, because it waited for a promise instead of looking at it.

**Simulator,** 100 riders and 300 orders in 2 minutes, each order followed live, app limited to 0.1 CPU and 512 MB on the laptop, two runs at the same time: all delivered, every stream ended correctly, no failed requests. From the rider's request until the customer saw the pickup: half within 2.3 seconds, 95% within 5.2 seconds. An app with more CPU is faster.

**Cost:** with only 0.1 CPU and 300 followers, riders see new orders several times later than without followers (one review measured about 30 instead of 7 seconds on a busy laptop). Nothing is lost and no request fails. More CPU solves it.

**Live check (25 Dec),** 100 riders and 300 orders in 2 minutes, each order followed live, from the laptop against the free server: 300 of 300 delivered, no failed requests, no order with two riders, no rider with too many orders, every stream ended correctly. A rider saw an order within 1.4 seconds for half of them and 2.1 seconds for 95%. The customer saw the pickup within 0.1 seconds for half and 0.6 seconds for 95%. So the slowdown we measured on the laptop at 0.1 CPU did not appear on the real server in this run.

## Part 7: AI support

**What we built.** `POST /api/support/ask` answers questions about one order. `GET /api/support/delays` shows admins which orders are late and why.

**How the AI stays honest.** Our code turns the order's data into finished, true sentences. The AI calls two tools to get them, picks the ones that answer the question, and may add only polite words from a fixed list. Any other word, and the customer gets the same facts without AI. So the AI cannot invent a status, even if the question tells it to.

**Delay reasons are rules, not AI.** An order has six steps, each with a time limit. The reason is the step that is furthest over its limit. The rule runs inside Postgres: with 200,000 orders and 5,000 late ones, the list took about 140 ms on the laptop.

**What we learned**
- We first wanted to search the AI's answer for wrong words. There is always a wrong word that you forget, so we turned it around: only known words are allowed.
- The model we had chosen was overloaded in both tries. A smaller one, `gemini-3.5-flash-lite`, answered in 1.5 to 6 seconds for two requests. In one test 13 of 14 questions got an AI answer, and one was too slow.
- The free plan refused us after 8 questions in half a minute. The customer then simply gets the fixed answer.
- We did not store when a rider accepted, so we could not tell a long search from a slow pickup. Our first answer was a new column. All three reviews found the same bug in it: during a deployment, the old copy of the app does not fill the column, and those orders would be called late forever. With a million orders, adding it would also have blocked all orders for 16 seconds. The `offers` table already holds the end of every offer, so now accepting saves the time there. No new column, no migration.
- A key pasted with a line break would have appeared in the log. The app now refuses such a key at the start, without showing it.
- Many tests suddenly failed with timeouts. The code from before Part 7 failed too: the laptop's disk was very slow. With Postgres in memory all tests passed in 16 seconds.

**Live check (25 Dec),** one order from start to end: five questions, five AI answers, in 1.7 to 5.4 seconds. A stranger was refused. One answer was a mistake: "Why is it late?" about an order that was not late got the sentence for other topics, not "The order is not late." Our check only makes sure that an answer is true, not that it fits the question.

## Part 8: rate limiting

**What we built.** Limits per minute: 10 logins and 30 calls for test users per internet address, 300 new orders per customer, 120 positions per rider, 20 questions per person. More gives error 429 with the time to wait. All users together get 7 AI answers per minute, and one user at most 5 of them, because Google's free plan is small. Payments, status changes, accepting and tracking have no limit: refusing those could harm a real order.

**How it counts.** Every minute has its own counter in Redis, so all copies of the app share it, and old counters disappear by themselves. The weakness: someone can use the limit at the end of one minute and again at the start of the next. For protecting a server that is good enough, and it needs only one trip to Redis.

**If Redis fails,** nobody is refused. If it is silent, each count waits half a second at most. Much shorter would be wrong too: a busy server answers late, and then the limits would stop working just when we need them.

**The repaired AI answer.** The AI sometimes refused "Why is it late?" as if it were about something else. Now our code adds the facts to every refusal, so the customer always gets a real answer.

**What we learned**
- `x-forwarded-for` can hold an address that the caller made up. Cloudflare stands in front of our server and writes the real one in `cf-connecting-ip`. We tried to fake that header on the live app, and Cloudflare answered 403.
- The first review found that one user could take all AI answers. A limit per user does not protect something that all users share.
- At first a silent Redis cost a request two more seconds. An old test for positions found it.

**Live check (25 Dec):** of 12 wrong logins, each with another made-up `x-forwarded-for`, numbers 11 and 12 got 429. "Why is it late?" got a real answer. The simulator delivered 300 of 300 orders with no failed request and no 429. A rider saw an order within 1.2 seconds for half of them and 2.1 seconds for 95%.

**One more error format.** While checking the README we found that an address such as `/api/%zz` got Fastify's own error format. Now it gets ours. The first version of the fix repeated the whole address in the message, with any private data in it. Our test found that, so the message is now a fixed text.

## The demo page

**What we built.** A web page that plays one real order: customer, kitchen, rider and a list of all requests. Five buttons try to break the server. It is a separate project, `tomato-live-web`.

**What the server needed.** Two small things. `WEB_URL` lets the browser call our API from that page only. `POST /api/eval/pay` plays the payment provider: it signs the payment and sends it to our own webhook. The page cannot do that itself, because everybody can read the code of a page, and with it the secret.

**What we learned**
- Dispatch asks every online rider within 10 km. Riders of the demo in Bengaluru could have received the orders of someone else's test. So the demo runs in six smaller cities, and rush hour in the Arabian Sea.
- A forgotten browser tab would keep the free database awake all day. After a minute without a click, the page finishes the order by itself and goes quiet.
- Three review rounds found bugs that our own happy path never showed. One lost answer made the page say "The server accepted too late. That is a bug!", because it took "no answer" for "no offer". The two must never be mixed up.
- One of our fixes broke something else: when we made the page go quiet after the delivery, the test buttons went quiet too. Now a test presses them after the delivery.
- An order that nobody can cancel and no rider takes stays in the queue and slows down other orders. So the page finishes the search even when the visitor leaves.

## Two orders on one route, and surges

**What we built.** When an order is ready, we first look for a rider near the restaurant who is about to pick up another order that fits on the same route. If there is none, the nearest rider is asked, as before. When more orders wait than there are riders without an order, a longer detour is allowed.

**Why it is safe.** The new code only changes the sequence in which riders are asked. The function in Postgres that takes a rider's place did not change, and neither did the locks.

**What we left out.** The arrival time does not count the stop at the other customer. Orders are still handled one by one, not planned together.

**What we learned.** Our first speed test looked good but had tested nothing: the 600 riders it picked had no orders. A result such as "found 0" needs a second look.

**A review found a serious mistake.** The database change first built a new index and then dropped an old one. While the old copy of the app was assigning riders, the two could wait for each other. Postgres then cancelled the change, and the new version could not start. Dropping the old index first takes the strongest lock at the beginning. After that, 72 of 72 upgrades under heavy traffic worked. Tests on a quiet database never show this.

## Accounts

**What we built.** Customers, restaurants and riders can sign up. With an email service they confirm their address, and can choose a new password when they forgot the old one. An admin approves restaurants and riders. Restaurants write a menu, and everyone can list their own orders. The page has a screen for each role.

**The biggest danger was our own live server.** Automatic tests create riders and restaurants on it. A stranger who signs up as a rider next to a test restaurant would have received its orders, and might never answer. So people who signed up and test users now live in two separate worlds.

**How we kept the change small.** All new checks are at the login. Whoever has not confirmed or is not approved gets no token, so the rules for orders, offers and tracking did not change. Only a new order now also compares its prices with the menu.

**What we learned**
- Forgotten orders must not cost anything. We wanted the search for a rider to end after 2 hours, but at first that forgot a rider who still had an open offer: the place would have stayed taken forever.
- The limit for new orders and the limit for the new list of orders shared one counter, because the counter knew only the address and not the method. Reading the list would have used up new orders. A test found it.
- A list with a limit needs the right sequence. A kitchen saw its newest 50 orders, so 50 newer ones could hide a dish that was still cooking. Now open and finished orders have their own limits, and a kitchen sees only paid ones.
- The 2 hours first counted from placing the order. A slow kitchen could then finish a dish that was never offered to anybody. Now they count from the moment the food is ready.
- The database change follows the lesson from last time: it takes its locks in the same sequence as the running app, and a test proves it.
