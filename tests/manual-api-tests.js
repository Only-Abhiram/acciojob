import { createHmac, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3000";
const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
let passed = 0;

async function send(path, options = {}) {
  return fetch(new URL(path, apiBaseUrl), options);
}

async function json(response) {
  return response.json();
}

function check(condition, description) {
  if (!condition) throw new Error(`FAIL: ${description}`);
  passed++;
  console.log(`PASS: ${description}`);
}

async function createOrder(actors, total = 12.5) {
  const key = randomUUID();
  const response = await send("/api/orders", {
    method: "POST",
    headers: {
      authorization: `Bearer ${actors.customers[0].token}`,
      "content-type": "application/json",
      "idempotency-key": key
    },
    body: JSON.stringify({ restaurant_id: actors.restaurants[0].id, total })
  });
  const body = await json(response);
  if (response.status !== 201) {
    throw new Error(`Order creation failed (${response.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

export async function createTestActors() {
  const response = await send("/api/eval/actors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 47.61, lng: -122.33 },
      rider_capacity: 2
    })
  });
  const body = await json(response);
  if (!response.ok) {
    throw new Error(
      `Actor setup failed (${response.status}): ${JSON.stringify(body)}. ` +
      "Set ENABLE_EVAL_ACTORS=true and restart the API."
    );
  }
  console.log(`Created test actors: customer=${body.customers[0].id}, restaurant=${body.restaurants[0].id}`);
  return body;
}

export async function testIdempotency(actors) {
  const key = randomUUID();
  const headers = {
    authorization: `Bearer ${actors.customers[0].token}`,
    "content-type": "application/json",
    "idempotency-key": key
  };
  const body = JSON.stringify({ restaurant_id: actors.restaurants[0].id, total: 12.5 });

  const firstResponse = await send("/api/orders", { method: "POST", headers, body });
  const first = await json(firstResponse);
  check(firstResponse.status === 201, "first request with an idempotency key creates an order (201)");

  const retryResponse = await send("/api/orders", { method: "POST", headers, body });
  const retry = await json(retryResponse);
  check(retryResponse.status === 200 && retry.id === first.id, "same key and payload returns the original order (200)");

  const conflictResponse = await send("/api/orders", {
    method: "POST",
    headers,
    body: JSON.stringify({ restaurant_id: actors.restaurants[0].id, total: 15 })
  });
  const conflict = await json(conflictResponse);
  check(
    conflictResponse.status === 409 && conflict.error?.code === "idempotency_conflict",
    "same key with a different payload is rejected (409)"
  );
  return first;
}

export async function testStateMachine(actors) {
  const order = await createOrder(actors);
  const response = await send(`/api/orders/${order.id}/status`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${actors.restaurants[0].token}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ status: "READY" })
  });
  const body = await json(response);
  check(
    response.status === 409 && body.error?.code === "invalid_transition",
    "illegal PLACED -> READY transition is rejected (409)"
  );
}

export async function testPaymentAndSupport(actors) {
  const order = await createOrder(actors);
  const restaurantHeaders = {
    authorization: `Bearer ${actors.restaurants[0].token}`,
    "content-type": "application/json"
  };

  const earlyAccept = await send(`/api/orders/${order.id}/status`, {
    method: "POST",
    headers: restaurantHeaders,
    body: JSON.stringify({ status: "ACCEPTED" })
  });
  const earlyAcceptBody = await json(earlyAccept);
  check(
    earlyAccept.status === 409 && earlyAcceptBody.error?.code === "payment_required",
    "order cannot be accepted before payment succeeds (409)"
  );

  const eventBody = JSON.stringify({
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: order.id, amount: order.total }
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", webhookSecret)
    .update(`${timestamp}.${eventBody}`)
    .digest("hex");
  const webhookRequest = (value) => send("/api/payments/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature": `t=${timestamp},v1=${value}`
    },
    body: eventBody
  });

  const forgedResponse = await webhookRequest("0".repeat(64));
  check(forgedResponse.status === 401, "forged payment webhook signature is rejected (401)");

  const paymentResponse = await webhookRequest(signature);
  check(paymentResponse.status === 200, "valid signed payment webhook is accepted (200)");
  const replayResponse = await webhookRequest(signature);
  check(replayResponse.status === 409, "replayed payment webhook is rejected without reprocessing (409)");

  const accepted = await send(`/api/orders/${order.id}/status`, {
    method: "POST",
    headers: restaurantHeaders,
    body: JSON.stringify({ status: "ACCEPTED" })
  });
  check(accepted.status === 200, "paid order can transition to ACCEPTED");

  const supportResponse = await send("/api/support/ask", {
    method: "POST",
    headers: {
      authorization: `Bearer ${actors.customers[0].token}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ order_id: order.id, question: "Where is my order?" })
  });
  const support = await json(supportResponse);
  check(
    supportResponse.status === 200 && support.status === "ACCEPTED",
    "support answer uses the real order status"
  );
}

export async function runManualTests() {
  passed = 0;
  const actors = await createTestActors();
  console.log(actors);
  await testIdempotency(actors);
  await testStateMachine(actors);
  await testPaymentAndSupport(actors);
  console.log(`\nManual API checks passed: ${passed}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runManualTests().catch((error) => {
    console.error(`Manual API checks failed: ${error.message}`);
    process.exitCode = 1;
  });
}
