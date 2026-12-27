# Deployment Endpoint Smoke Test

**Target:** `http://ec2-13-60-84-91.eu-north-1.compute.amazonaws.com:3000`
**Date:** 2026-12-27
**Result:** All documented routes were reachable and returned the expected response for unauthenticated or invalid-signature requests. This was a smoke test, not an authenticated end-to-end workflow test.

| Endpoint | Result | Observation |
| --- | --- | --- |
| `GET /health` | PASS | `200`, `{"status":"ok"}` |
| `GET /docs` | PASS | `200`, Swagger UI served |
| `POST /api/orders` | PASS | `401`, bearer token required; request included `Idempotency-Key` |
| `POST /api/orders/:id/status` | PASS | `401`, bearer token required |
| `POST /api/riders/:id/location` | PASS | `401`, bearer token required |
| `POST /api/riders/:id/offers/:offerId/accept` | PASS | `401`, bearer token required |
| `GET /api/orders/:id` | PASS | `401`, bearer token required |
| `GET /api/orders/:id/track` (SSE) | PASS | `401`, bearer token required |
| `GET /api/riders/:id/offers` | PASS | `401`, bearer token required |
| `POST /api/payments/webhook` | PASS | `401`, invalid/missing signature rejected |
| `POST /api/support/ask` | PASS | `401`, bearer token required |
| `POST /api/eval/actors` | PASS | Zero-actor request returned `200` with empty actor lists; no actors created |

Authenticated order, rider, tracking, and support workflows were not exercised. The deployment serves plain HTTP, and the HTTPS probe failed, so no bearer tokens or real webhook signatures were sent. The bare `/` path returns `404`; the service exposes `/health` and `/docs` instead.
