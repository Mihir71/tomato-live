# Edge cases

A case is closed only when the last column names a passing test.

| # | Part | Case | Expected | Test |
|---|---|---|---|---|
| 1 | 1 | No token, bad token, expired token | 401 in the standard error format | `tests/auth.test.ts`: ... gives 401 in the standard format; changing the role inside a token gives 401 |
| 2 | 1 | Valid token, wrong role | 403 | `tests/auth.test.ts`: a route for restaurants and admins answers a ... with ... |
| 3 | 1 | Customer reads another customer's order | Refused, no data leaked | `tests/orders.test.ts`: only the people of an order can read it |
| 4 | 1 | Rider sends location or accepts as another rider | 403 | `tests/dispatch.test.ts`: riders can see and accept only their own offers; `tests/rider-locations.test.ts` for positions |
| 5 | 1 | Eval endpoint with its flag off | 404 | `tests/eval.test.ts`: the endpoint does not exist when EVAL_ENABLED is false |
| 6 | 2 | Same idempotency key, same body, in parallel | One order, same response | `tests/orders.test.ts`: 50 requests at once with one key make one order |
| 7 | 2 | Same key, different body | 422 | `tests/orders.test.ts`: the same key with a different order gives 422 |
| 8 | 2 | Missing key | 400 | `tests/orders.test.ts`: no Idempotency-Key gives 400 |
| 9 | 2 | Same key used by two customers | Two separate orders | `tests/orders.test.ts`: two customers can use the same key |
| 10 | 2 | Illegal or backward transition | 409, nothing changes | `tests/orders.test.ts`: of all 120 combinations only the ten legal steps work, and the others change nothing |
| 11 | 2 | Cancel after pickup | 409 | `tests/orders.test.ts`: of all 120 combinations only the ten legal steps work, and the others change nothing |
| 12 | 3 | Forged signature or changed body | 401 | `tests/payments.test.ts`: another secret, a changed amount and one added space give 401 |
| 13 | 3 | Timestamp older than 5 minutes | 401 | `tests/payments.test.ts`: a message from 6 minutes ago gives 401 |
| 14 | 3 | Same event id twice, also in parallel | One effect | `tests/payments.test.ts`: the same event 20 times at once is saved once, and every sender gets 200 |
| 15 | 3 | Amount differs from total | Rejected, order stays unpaid | `tests/payments.test.ts`: an amount of ... for an order of 241 gives 422 |
| 16 | 3 | Payment arrives for a cancelled order | Recorded, order not revived, refund due | `tests/payments.test.ts`: a payment for a cancelled order is recorded, but does not bring the order back |
| 17 | 3 | Restaurant accepts an unpaid order | 409 | `tests/payments.test.ts`: the restaurant can accept an order only after it is paid |
| 18 | 4 | Coordinates out of range | 400 | `tests/rider-locations.test.ts`: a wrong position is refused |
| 19 | 4 | Rider silent for 60 seconds | Offline, not found by the search, back with the next position | `tests/rider-locations.test.ts`: a rider silent for 60 seconds is offline and deleted, and comes back with the next position |
| 20 | 5 | Two workers dispatch one order | One pending offer | `tests/dispatch.test.ts`: many workers on one order make one offer; the database itself refuses a second open offer for one order |
| 21 | 5 | Many orders compete for one rider | Never above capacity | `tests/dispatch.test.ts`: many orders at once never fill a rider above capacity |
| 22 | 5 | Accept after 30 seconds | 409 OFFER_EXPIRED, goes to next rider | `tests/dispatch.test.ts`: a late accept gets 409, and the order goes to the next rider |
| 23 | 5 | Accept races with expiry | Exactly one wins | `tests/dispatch.test.ts`: when accept and expiry arrive together, exactly one wins; an accepted offer never expires |
| 24 | 5 | Accept races with cancel | Consistent state, slot released | `tests/dispatch.test.ts`: when accept and cancel arrive together ...; cancelling withdraws the offer and frees the place, before and after it is accepted |
| 25 | 5 | Same rider accepts twice | 200, one assignment | `tests/dispatch.test.ts`: accepting twice gives 200 twice and one assignment |
| 26 | 5 | No rider nearby | Order waits and is tried again. One radius of 10 km, nearest first, so widening is not needed | `tests/dispatch.test.ts`: with no free rider near, the order waits |
| 27 | 5 | Every rider ignored the offer | A new round starts | `tests/dispatch.test.ts`: when every rider ignored the order, a new round starts with the nearest |
| 28 | 5 | Job lost, duplicated, or worker crashes midway | The worker adds missing orders to the queue every 30 seconds | `tests/dispatch.test.ts`: orders missing in the queue are found at the start and while the app runs; many workers on one order make one offer |
| 29 | 5 | Redis restarts and loses everything | READY orders still dispatched | `tests/dispatch.test.ts`: orders missing in the queue are found at the start and while the app runs |
| 30 | 6 | Client reconnects | Full snapshot first | `tests/tracking.test.ts`: a client that reconnects gets the full picture first |
| 31 | 6 | Subscribe to a finished order | Final state, then close | `tests/tracking.test.ts`: following a finished order gives the final state, then the stream ends |
| 32 | 6 | Rider location is stale | ETA marked stale, never invented | `tests/tracking.test.ts`: the ETA of a silent rider becomes stale ...; with a rider whose position is unknown there is no invented ETA |
| 33 | 7 | AI is down or slow | Template answer from real data | `tests/support.test.ts`: the fixed answer is used when the AI answers with an error / never answers |
| 34 | 7 | AI states a wrong status | Blocked and replaced | `tests/support.test.ts`: an answer that is not true or not checkable is replaced |
| 35 | 7 | Question asks about someone else's order | Refused | `tests/support.test.ts`: strangers and broken questions are refused before the AI is asked |
| 36 | 7 | Prompt injection in the question | Tools stay limited to own order | `tests/support.test.ts`: an answer that is not true or not checkable is replaced; strangers and broken questions are refused |
| 37 | 8 | Graders' simulator load | Never rate limited | `npm run simulate` with 300 orders in 60 seconds: no request refused |
| 38 | 0 | `PORT` is empty, not a number, or outside 1-65535 | App refuses to start and names the setting | `tests/config.test.ts`: refuses PORT "..." and names the setting |
| 39 | 0 | Redis accepts the connection at startup but never answers | App stops after a few seconds with a clear log line | `tests/databases.test.ts`: connecting fails when Redis accepts the connection but never answers |
| 40 | 0 | Neon closes an idle connection | App survives and reconnects | `tests/databases.test.ts`: the pool recovers after Postgres drops its connection |
| 41 | 0 | Two copies of the app run migrations at once | Each migration runs once | `tests/databases.test.ts`: migrations are safe to repeat and to start twice at once |
| 42 | 0 | Redis goes silent while the app is running | Connection is dropped after 10 s and reopened | `tests/databases.test.ts`: Redis reconnects when a working connection goes silent |
| 43 | 0 | Postgres connection error is logged | Only the reason, no address or keys | `tests/databases.test.ts`: a dropped connection is logged without the database address or connection keys |
| 44 | 2 | Postgres is frozen during shutdown, once routes use it | App still stops within a time limit | `tests/shutdown.test.ts`: the app still stops when a request never finishes. Also checked with real stop signals in Linux containers |
| 45 | 1 | `JWT_SECRET` is missing or shorter than 32 characters | App refuses to start, names the setting, never shows the value | `tests/config.test.ts`: refuses a token secret shorter than 32 characters without showing it |
| 46 | 1 | The database fails halfway through a transaction | Nothing is saved, the app keeps running | `tests/eval.test.ts`: a database failure halfway creates nobody; losing the connection inside a transaction does not stop the app |
| 47 | 1 | A connection dies while a failed transaction is being undone | It is closed, so the next request never gets it | `tests/eval.test.ts`: a connection goes back to the pool only if it could roll back |
| 48 | 1 | Someone tries emails to find out which ones exist | Same answer and same hashing work for a wrong email and a wrong password | `tests/login.test.ts`: ... gives the same 401; an unknown email does the same slow hashing work as a real one |
| 49 | 1 | The app restarts, or two copies start at once, with test accounts on | No duplicate accounts, and a changed password takes effect | `tests/login.test.ts`: starting again adds no accounts, and a new password replaces the old one |
| 50 | 1 | Password or hash in an answer or a log | Never | `tests/login.test.ts`: the database holds only a hash, and answers and logs hold neither password nor hash |
| 51 | 2 | Prices that decimals cannot hold exactly, such as 0.1 + 0.2 | Exact total, counted in whole paise | `tests/orders.test.ts`: the total is exact for ... |
| 52 | 2 | Customer sends their own total or status | Ignored | `tests/orders.test.ts`: a total or status sent by the customer is ignored |
| 53 | 2 | A name holds a null character, which Postgres cannot store | 400, not 500 | `tests/orders.test.ts`: a name Postgres cannot store gives 400 and saves nothing |
| 54 | 2 | A limit for new orders is lowered later | Old orders stay readable | `tests/orders.test.ts`: an old order above the limits of today can still be read |
| 55 | 2 | An order fails, then the customer tries again with the same key | The key still works | `tests/orders.test.ts`: a key can be used again after its order failed |
| 56 | 2 | The same status change arrives many times at once | One works, the rest get 409, one history row | `tests/orders.test.ts`: 20 equal changes at once |
| 57 | 2 | Another restaurant, or a rider who is not assigned, changes the status | 403, nothing changes | `tests/orders.test.ts`: only the right person can change the status |
| 58 | 2 | Customer cancels while the restaurant accepts | Exactly one wins, the other gets 409 | `tests/orders.test.ts`: when the customer cancels while the restaurant accepts, exactly one of them wins |
| 59 | 2 | Another customer or restaurant cancels an order | 403, nothing changes | `tests/orders.test.ts`: strangers cannot cancel an order |
| 60 | 2 | The app is stopped while a request runs on a connection the client keeps open | The request gets its answer, then the app stops | `tests/shutdown.test.ts`: a running request is finished before the app stops |
| 61 | 3 | An unsigned message is sent as another content type, or with no body | 401, nothing is read | `tests/payments.test.ts`: another content type or no body does not get around the signature |
| 62 | 3 | The database fails while a payment is saved, and the provider sends it again | 500 first, then saved once | `tests/payments.test.ts`: an event can be sent again after the database failed |
| 63 | 3 | Payment and cancelling arrive together | Order cancelled, full refund due | `tests/payments.test.ts`: when payment and cancelling arrive together, the refund is always due |
| 64 | 3 | An order is paid twice | Second payment is due back | `tests/payments.test.ts`: a second payment for the same order is due back |
| 65 | 3 | The provider sends another event, such as a failed payment | 200, nothing changes | `tests/payments.test.ts`: another event ... is answered with 200 and changes nothing |
| 66 | 4 | A rider sends a position for another rider | 403, nothing saved | `tests/rider-locations.test.ts`: nobody can send a position for another rider |
| 67 | 4 | A place too close to the poles for Redis | 400, for riders, orders and restaurants | `tests/rider-locations.test.ts`: latitude Redis cannot store |
| 68 | 4 | Redis is silent while riders send positions | 503 within a few seconds | `tests/rider-locations.test.ts`: when Redis stays silent, a position gets 503 within a few seconds |
| 69 | 4 | Redis is down for a long time | 503 at once, nothing piles up in memory, works again by itself | `tests/rider-locations.test.ts`: without Redis a position gets 503 and is not kept in memory |
| 70 | 4 | A limit for new orders changes | Old orders stay readable | `tests/orders.test.ts`: an old order stays readable when its place is outside the limits for new orders |
| 71 | 4 | A silent rider comes back while another copy of the app deletes them | Never left with a position but no time, so they can still go offline | `tests/rider-locations.test.ts`: a rider who comes back while another app deletes them ... |
| 72 | 4 | Hundreds of riders near one restaurant | All are found, so full riders cannot hide a free one | `tests/rider-locations.test.ts`: every rider in the radius is found, also in a crowd |
| 73 | 5 | A place becomes free while an order waits | The oldest waiting orders are looked at at once, also when the very oldest has no rider near | `tests/dispatch.test.ts`: a delivered order frees a place for a waiting order at once, also when older orders have no rider near |
| 74 | 5 | Orders wait while no rider is online | No Postgres queries, so the free database can sleep | `tests/dispatch.test.ts`: while no rider is online, a waiting order does not use Postgres |
| 75 | 5 | One order hangs, or its database connection dies silently | The query fails after 10 seconds, other orders go on | `tests/dispatch.test.ts`: one order that hangs does not stop the others |
| 76 | 6 | The customer is connected to another copy of the app | Updates arrive through Redis | `tests/tracking.test.ts`: updates reach a customer who is connected to another copy of the app |
| 77 | 6 | A client reads too slowly, or leaves | It misses messages and the memory stays small; a left stream is forgotten | `tests/tracking.test.ts`: a client that does not read cannot fill the memory ... |
| 78 | 6 | The app closes while streams are open | The streams end, the client reconnects to the new copy | `tests/tracking.test.ts`: closing the app ends the open streams ... |
| 79 | 6 | Redis is away while an order changes | The change is saved, and streams catch up | `tests/tracking.test.ts`: news that was lost while Redis was away is read again; without Redis a status change still works ... |
| 80 | 6 | An old position or a slow read arrives after newer news | The newer news stays | `tests/tracking.test.ts`: news that arrives late never replaces newer news |
| 81 | 6 | Streams are open but no rider is online | No Postgres queries | `tests/tracking.test.ts`: an open stream does not use Postgres while no rider is online |
| 82 | 6 | Announcing a change, or reading it, fails once | It is announced again within seconds, also while no rider is online | `tests/tracking.test.ts`: news that failed once is announced again, also while no rider is online |
| 83 | 6 | HEAD request to the stream | 404, no stream stays open | `tests/tracking.test.ts`: a HEAD request opens no stream |
| 84 | 6 | A client stops reading, then the app closes, before or after the delivery | Closing does not wait for it | `tests/tracking.test.ts`: a client that has stopped reading does not block closing the app |
| 85 | 7 | Two steps of an order were slow | One reason: the step furthest over its limit | `tests/support.test.ts`: delay reason: two slow steps |
| 86 | 7 | Question about a cancelled order | Never called late | `tests/support.test.ts`: a cancelled order is never called late |
| 87 | 7 | Rider is silent, or their position is unknown | Careful ETA, or none | `tests/support.test.ts`: a silent rider gives a careful ETA, and an unknown position gives none |
| 88 | 7 | Redis fails during a question | Answer without ETA | `tests/support.test.ts`: support still answers when Redis fails |
| 89 | 7 | No Gemini key | The app starts, support answers without AI | `tests/support.test.ts`: without a key, no request is sent |
| 90 | 7 | Private data in the AI request | We send no ids, tokens or positions | `tests/support.test.ts`: no ids, tokens or positions are sent to the AI |
| 91 | 7 | A rider accepts through an old copy of the app during a deployment | Delay reason stays right, at most 30 seconds off | The time is read from the offer, which every version saves |
| 92 | 7 | Order is cancelled while a question is answered | Answer describes the moment of the question | `tests/support.test.ts`: an order cancelled during the question is not called "not late" |
| 93 | 7 | Gemini key pasted with a line break | App refuses to start, key is not shown | `tests/config.test.ts`: refuses the broken Gemini key |
| 94 | 8 | Requests of one user reach two copies of the app | Counted together | `tests/rate-limit.test.ts`: the limit is shared by two copies of the app |
| 95 | 8 | A caller makes up an address to log in more often | Still limited | `tests/rate-limit.test.ts`: logins are counted by the address from Cloudflare. Live: Cloudflare answers 403 to a false header |
| 96 | 8 | Redis is down | Nobody is refused | `tests/rate-limit.test.ts`: without Redis, nobody is refused |
| 97 | 8 | Redis is silent | Each count waits half a second at most: orders once, support questions up to three times | `tests/rate-limit.test.ts`: a silent Redis holds up each count for only half a second |
| 98 | 8 | Many people ask support at once | Seven AI answers per minute, at most five for one user, then the fixed answer | `tests/support.test.ts`: the AI gets seven questions per minute, at most five from one user |
| 99 | 7 | The AI thinks that a question is about something else | The facts come with the refusal | `tests/support.test.ts`: an AI answer that only refuses the question still brings the facts |
| 100 | 8 | A home with IPv6 has very many addresses | Not possible today: the live app has only IPv4 addresses | Checked in DNS on 25 Dec |
| 101 | 1 | An address that cannot be read, such as `/api/%zz`, or with a part that is too long | 400 or 414 in the standard error format, without repeating the address | `tests/app.test.ts`: an address that cannot be read gives an error in the standard format |
| 102 | Page | Another website calls the API from a browser | The browser refuses: only the page in `WEB_URL` is allowed | `tests/app.test.ts` |
| 103 | Page | Someone pays another customer's order with pretend money, or the test mode is off | Refused | `tests/mock-provider.test.ts` |
| 104 | Page | A visitor forgets an open demo page | It finishes the order after a minute and then sends nothing | `tests/order-demo.test.ts` in the page's project |
| 105 | 8 | Second order on the same route, but another rider is nearer | The rider who is about to collect the first order is asked first | `tests/dispatch.test.ts`: a second order on the same route goes to the rider who collects the first, not to the nearest |
| 106 | 8 | Second order in the other direction | The nearest rider | `tests/dispatch.test.ts`: a second order in the other direction goes to the nearest rider |
| 107 | 8 | That rider has left with the food, is over 2 km away, or has two orders | The nearest rider | `tests/dispatch.test.ts`: a rider who has left with the food, is too far away or has two orders gets no preference |
| 108 | 8 | That rider ignores the second order | The nearest rider is next | `tests/dispatch.test.ts`: a rider who ignored the second order is not preferred again |
| 109 | 8 | More orders wait than there are riders without an order | A detour of up to 3 km instead of 1 km | `tests/dispatch.test.ts`: with more waiting orders than riders without an order, a longer detour is accepted |
| 110 | 8 | Many orders wait, but more than 10 km away | No surge here | `tests/dispatch.test.ts`: orders waiting outside the area are no surge |
| 111 | 8 | The database change for shared routes runs while the old copy of the app is assigning riders | The change succeeds, and the old copy has no errors | `tests/databases.test.ts`: migration 008 and a running copy of the app never wait for each other in a circle |
| 112 | Accounts | Someone signs up as an admin, or tries to approve themselves | Refused, or ignored | `tests/accounts.test.ts`: signing up with the role admin ... gives 400; nobody can approve themselves while signing up |
| 113 | Accounts | Ten sign-ups with one email at the same moment | One account, nine times 409 | `tests/accounts.test.ts`: ten sign-ups with one email at the same moment create one complete account |
| 114 | Accounts | Login before the emailed link was opened, or before the approval | 403, no token | `tests/accounts.test.ts`: with an email service, a customer first has to open the link, which works once; a new ... waits for an admin |
| 115 | Accounts | A link is used twice, too late, or for something else | 410 | `tests/accounts.test.ts`: a forgotten password is changed with a link that works once and runs out after an hour |
| 116 | Accounts | Someone tries to find out who has an account through a forgotten password | The same answer for everyone | `tests/accounts.test.ts`: a forgotten password is changed ... |
| 117 | Accounts | Someone asks for many emails to a stranger's address | One email of each kind in 5 minutes | `tests/accounts.test.ts`: logging in too early sends a new link, but only one every five minutes |
| 118 | Accounts | The email service is down or refuses | The account exists, and the log holds no address and no link | `tests/accounts.test.ts`: signing up works while the email service is down, and the log holds nothing private |
| 119 | Accounts | The email service is switched off while people wait for an email | They can log in | `tests/accounts.test.ts`: someone who waited for an email can log in when the email service is switched off |
| 120 | Accounts | A rider who signed up stands next to a test restaurant, or the other way round | Never gets its orders | `tests/dispatch.test.ts`: riders who signed up never get orders of test restaurants, and test riders never those of the others |
| 121 | Accounts | Many forgotten orders of people who signed up | No surge for test orders, and a waiting test order still gets a free place at once | `tests/dispatch.test.ts`: riders and waiting orders of people who signed up do not change what counts as a surge for test orders; older orders of people who signed up do not hold up a waiting test order when a place becomes free |
| 122 | Accounts | The search ends after 2 hours while an offer is still open | The rider can accept it, or gets the place back | `tests/dispatch.test.ts`: when the search ends while an offer is open, the rider can still accept it, or gets the place back |
| 123 | Accounts | A customer changes the price in the request | 422 at restaurants who signed up | `tests/restaurants.test.ts`: customers can order only what is on the menu, at its price |
| 124 | Accounts | The menu changes between an order and its repeated request | The first order comes back | `tests/restaurants.test.ts`: a repeated order still gives the first one after the menu has changed |
| 125 | Accounts | A menu is saved many times at the same moment | One complete menu | `tests/restaurants.test.ts`: saving menus many times at once leaves one complete menu |
| 126 | Accounts | The database change for accounts runs while the old copy of the app takes orders | The change succeeds, and the old copy has no errors | `tests/databases.test.ts`: migration 009 and a running copy of the app that places an order never wait for each other in a circle |
| 127 | 8 | Reading the list of orders uses up the limit for new orders | Counted separately | `tests/rate-limit.test.ts`: reading the list of orders does not use up the new orders of a customer |
| 128 | Accounts | Many newer orders while one is cooking, or many open orders when one is delivered | Both stay in the list | `tests/restaurants.test.ts`: open and finished orders never push each other out of the list |
| 129 | Accounts | An email could not be sent | The next login sends a new link at once | `tests/accounts.test.ts`: after an email that could not be sent, the next login sends a new link at once |
| 130 | Accounts | Someone asks support about an order after the search for a rider has ended | The answer says so and promises no arrival time | `tests/support.test.ts`: support does not promise a rider when the search for one has ended |
