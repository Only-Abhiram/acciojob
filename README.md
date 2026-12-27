# Tomato Dispatch API

TypeScript backend for order lifecycle, payment confirmation, rider dispatch, and live tracking. PostgreSQL is the source of truth; Redis stores rider locations and runs the BullMQ dispatch queue.

## Run locally

Requirements: Node.js 22+, npm, and Docker Compose.

```powershell
Copy-Item .env.example .env
docker compose up -d
npm install
npm run dev
```

In a second terminal, start the asynchronous worker:

```powershell
npm run dev:worker
```

The API applies the SQL migration on startup. OpenAPI UI is at `http://localhost:3000/docs`. Set `ENABLE_EVAL_ACTORS=true` to enable the required test actor endpoint. The webhook secret defaults to the test value from the brief; use a secret from the environment outside the test setup.

Build the API image with `docker build -t tomato-dispatch .`. Run one instance with the default command for the API and a second instance with `npm run start:worker` for dispatch; both use the same image and environment variables.

Run `npm test` for unit tests and `npm run test:integration` for PostgreSQL/Redis-backed API and dispatch concurrency tests. The integration tests require the Compose services to be running. `npm run typecheck:all` checks both application and test TypeScript. `npm run simulate` runs the 200-order/100-rider scenario; options such as `-- --orders=300 --timeout-ms=120000` can exercise the evaluation load.

To manually exercise the API, set `ENABLE_EVAL_ACTORS=true`, start the API and worker, then run `npm run test:manual` in another terminal. Configure Azure variables below for the support check. The script prints each check and tests idempotency, legal order transitions, signed payment replay, and support grounding. It creates test actors and orders in the local database.

## Evaluation API contract

OpenAPI documentation is served at `GET /docs`; `GET /health` is the health check. Authenticated routes require `Authorization: Bearer <JWT>`.

- `POST /api/orders` creates an order. Send `Idempotency-Key` and a JSON body containing `restaurant_id`, `total`, and optional `delivery: { "lat": number, "lng": number }`.
- Order responses include `id`, `status`, and `total`. `POST /api/orders/:id/status` changes the order status; `GET /api/orders/:id` returns order details; `GET /api/orders/:id/track` streams Server-Sent Events.
- `POST /api/riders/:id/location` updates a rider location; `GET /api/riders/:id/offers` returns `{"offers":[{"offer_id":"...","order_id":"..."}]}`; `POST /api/riders/:id/offers/:offerId/accept` accepts an offer.
- `POST /api/eval/actors` is a test hook enabled by `ENABLE_EVAL_ACTORS=true`. Example request:

  ```json
  {"riders":1,"restaurants":1,"customers":1,"near":{"lat":37.77,"lng":-122.42},"rider_capacity":2}
  ```

  It returns `riders`, `restaurants`, and `customers` arrays of `{ "id", "token" }` objects; rider objects also include `capacity`.
- `POST /api/payments/webhook` accepts `{"id":"...","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":number}}`. Sign the exact raw request body with HMAC-SHA256 using `"<unix timestamp>.<raw body>"` and send `X-Signature: t=<unix timestamp>,v1=<hex digest>`. Use `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` only for the evaluation setup; use a private secret elsewhere.

## Public EC2 deployment

For an Ubuntu EC2 deployment, point the `api` DNS A record at the instance's Elastic IP and configure Nginx with Certbot to terminate HTTPS and proxy to the app on port 3000. Allow inbound ports 80 and 443; after HTTPS works, remove public access to port 3000. Once DNS and TLS are configured, the evaluation URLs are `https://api.abhiram.lol/health` and `https://api.abhiram.lol/docs`.

## API notes

All authenticated routes use `Authorization: Bearer <JWT>`. Tokens for test actors are returned by `POST /api/eval/actors`. `POST /api/orders` accepts `restaurant_id`, `total`, and optional `delivery: { lat, lng }`; send a unique `Idempotency-Key` header. A successful payment webhook marks the order paid, but the restaurant must then move it to `ACCEPTED` and later `READY`.

When an order becomes `READY`, the API stores a dispatch event in a PostgreSQL outbox within the same transaction and returns without waiting for a rider. The worker publishes pending outbox events to BullMQ and offers the order to one nearby online rider for 30 seconds. Offers and capacity reservations are stored transactionally in PostgreSQL. An expired offer is released and the next eligible rider is tried. A rider that has not sent a location ping in 60 seconds is excluded.

`GET /api/orders/:id/track` is an authenticated Server-Sent Events stream. It emits an `update` event every two seconds with order status, the current rider location when available, and a straight-line ETA estimate. For clients that cannot attach an Authorization header to `EventSource`, use `fetch()` and read the response stream.

The support endpoint uses LangChain's `ChatOpenAI` integration with Azure's OpenAI v1-compatible endpoint and tool calls for order snapshots and delay classification. Configure `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT` (the `/openai/v1/` base URL), and `AZURE_OPENAI_CHAT_DEPLOYMENT` (the deployment name); no API version is required. Without these, `/api/support/ask` returns an explicit configuration error. The tools enforce customer ownership and read status/location/timing from the database and Redis. Final response facts are composed from those tool results rather than free-form model claims. `SUPPORT_DELAY_THRESHOLD_MINUTES` controls the delay threshold.

## Concurrency invariants

- Order creation serializes requests sharing a customer/idempotency key and rejects reuse with a different payload.
- A transactional outbox prevents a committed `READY` order from losing its dispatch request if Redis is temporarily unavailable.
- Dispatch locks the order before creating an offer and locks a rider before counting reserved and active assignments.
- Partial unique indexes allow at most one open offer and one active assignment per order.
- Offer acceptance checks its database expiry timestamp, so a late accept is rejected even if the timeout worker was delayed.
- Payment event IDs are unique; replayed events receive `409`, webhook signatures cover the timestamp and exact raw body, and signatures older than five minutes are rejected.
