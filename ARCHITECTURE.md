# Architecture

## Overview

Tomato Dispatch is a TypeScript/Fastify API with a separate BullMQ worker. PostgreSQL is the source of truth for actors, orders, payments, offers, and assignments. Redis provides rider geospatial/online state and backs the dispatch queue. Azure OpenAI is an optional dependency for support responses.

## Runtime componentss

- **API (`src/server.ts`, `src/app.ts`)** — Registers REST routes, JWT auth, request validation, Swagger/OpenAPI at `/docs`, and `/health`. It listens on the configured port (3000 by default) and runs database migrations at startup.
- **Dispatch worker (`src/worker.ts`)** — Consumes BullMQ jobs with concurrency 20. It publishes pending outbox entries every second, sweeps expired offers every five seconds, and handles dispatch and offer-timeout jobs.
- **PostgreSQL (`src/db.ts`, `migrations/`)** — Durable system of record. Both API and worker apply ordered, versioned SQL migrations under a PostgreSQL advisory lock.
- **Redis (`src/redis.ts`)** — Stores rider locations in a GEO index, tracks rider online status with expiring keys, and hosts the BullMQ `dispatch` queue.
- **Azure OpenAI (`src/services/support-agent.ts`)** — Optional tool-calling model used by the support endpoint. The API returns a configuration error when the required Azure settings are absent.

## Order and payment flow

1. A customer creates an order with an `Idempotency-Key`. The API serializes requests for the same customer/key, hashes the request payload, and stores the key and order in one PostgreSQL transaction. Reusing a key with a different payload is rejected.
2. The payment webhook verifies an HMAC-SHA256 signature over the timestamp and exact raw body, rejects signatures older than five minutes, and records unique payment event IDs. A successful event marks the order paid.
3. Restaurant, customer, and rider status changes are checked against the allowed state transitions and actor role. The order update and status-event history are committed together.
4. When an order becomes `READY`, the same transaction inserts a dispatch-outbox entry. The API does not wait for Redis or rider selection before responding.

## Dispatch flow

The worker claims unpublished outbox entries with `FOR UPDATE SKIP LOCKED`, adds dispatch jobs to BullMQ, and marks entries as published. Dispatch searches Redis for nearby riders inside the configured radius (5 km by default) and filters out riders whose online key has expired.

For each candidate, PostgreSQL transactions lock the order and rider, enforce rider capacity, then create a 30-second offer and a reserved assignment. Riders accept offers through the API; acceptance verifies ownership and expiry while updating the offer, assignment, and order in one transaction. Expired offers are released and dispatch is retried.

## Live tracking and support

`GET /api/orders/:id/track` is an authenticated Server-Sent Events endpoint. Every two seconds it reads order status from PostgreSQL and the current online rider location from Redis, then emits an update with a straight-line ETA estimate. The stream closes when the order is delivered or cancelled.

The support endpoint uses Azure OpenAI to request specific data tools, not to invent order facts. The tools read the order snapshot and rider location from PostgreSQL and Redis and enforce customer ownership (admins may access any order). Delay classification uses the configured threshold and records qualifying delay reasons; the API composes the final answer from tool results.

## Persistence and invariants

The SQL schema includes actors, riders, orders, order-status events, idempotency keys, payment events, offers, assignments, the dispatch outbox, and support delay reasons. Transactions and database constraints protect key invariants:

- At most one open offer exists per order, and at most one reserved or active assignment exists per order.
- Offer acceptance checks the database expiry timestamp, so a delayed timeout job cannot make an expired offer valid.
- Payment event IDs are unique, making webhook replays detectable.
- A committed `READY` transition cannot lose its dispatch request if Redis is unavailable; the worker can publish the durable outbox entry later.

## Authentication and deployment

JWTs identify actors and their `customer`, `restaurant`, `rider`, or `admin` role. Route handlers also enforce resource ownership. Payment webhooks use timestamped HMAC signatures instead of bearer tokens. Configuration is loaded from environment variables; see `.env.example` and the setup/evaluation contract in `README.md`.

For local development, Docker Compose provides PostgreSQL 16 and Redis 7. Run the API and worker as separate processes against the same database and Redis instance. A public deployment can place an HTTPS reverse proxy in front of the API while keeping the worker private.
