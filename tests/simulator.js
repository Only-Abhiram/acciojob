import { createHmac, randomUUID } from "node:crypto";

const apiBaseUrl = process.env.API_BASE_URL ?? "http://localhost:3000";
const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const center = { lat: 47.61, lng: -122.33 };
const options = new Map(process.argv.slice(2).map((arg) => {
  const [key, value] = arg.replace(/^--/, "").split("=");
  return [key, value];
}));
const riderCount = Number(options.get("riders") ?? 100);
const orderCount = Number(options.get("orders") ?? 200);
const capacity = Number(options.get("capacity") ?? 2);
const timeoutMs = Number(options.get("timeout-ms") ?? 120_000);
const deliveryMs = Number(options.get("delivery-ms") ?? 500);

if (!Number.isInteger(riderCount) || riderCount < 1 || riderCount > 1000) {
  throw new Error("--riders must be an integer from 1 to 1000");
}
if (!Number.isInteger(orderCount) || orderCount < 1 || orderCount > 1000) {
  throw new Error("--orders must be an integer from 1 to 1000");
}
if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) {
  throw new Error("--capacity must be an integer from 1 to 100");
}
if (!Number.isInteger(deliveryMs) || deliveryMs < 0 || deliveryMs > 60_000) {
  throw new Error("--delivery-ms must be an integer from 0 to 60000");
}

async function request(path, { token, body, ...options } = {}) {
  const headers = new Headers(options.headers);
  if (body !== undefined) headers.set("content-type", "application/json");
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(new URL(path, apiBaseUrl), {
    ...options,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const responseText = await response.text();
  let responseBody;
  try {
    responseBody = responseText ? JSON.parse(responseText) : null;
  } catch {
    responseBody = responseText;
  }
  if (!response.ok) {
    throw new Error(`${options.method ?? "GET"} ${path} returned ${response.status}: ${JSON.stringify(responseBody)}`);
  }
  return responseBody;
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index], index);
    }
  }));
}

async function signPayment(order) {
  const eventBody = JSON.stringify({
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: order.id, amount: order.total }
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", webhookSecret)
    .update(`${timestamp}.${eventBody}`)
    .digest("hex");
  const response = await fetch(new URL("/api/payments/webhook", apiBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature": `t=${timestamp},v1=${signature}`
    },
    body: eventBody
  });
  if (!response.ok) throw new Error(`Payment webhook returned ${response.status}: ${await response.text()}`);
}

const actors = await request("/api/eval/actors", {
  method: "POST",
  body: {
    riders: riderCount,
    restaurants: 1,
    customers: Math.min(20, orderCount),
    near: center,
    rider_capacity: capacity
  }
});
console.log(`Created ${actors.riders.length} riders and ${actors.customers.length} customers.`);

let movement = 0;
const pingRiders = async () => {
  movement += 1;
  await mapLimit(actors.riders, 100, async (rider, index) => {
    const angle = movement / 8 + index * 0.17;
    const response = await request(`/api/riders/${rider.id}/location`, {
      method: "POST",
      token: rider.token,
      body: {
        lat: center.lat + Math.sin(angle) * 0.001,
        lng: center.lng + Math.cos(angle) * 0.001
      }
    });
    return response;
  });
};

const orders = [];
const startedAt = Date.now();
let heartbeatTimer;
let processingOffers = false;
const completedOrderIds = new Set();
const acceptedOfferIds = new Set();
const activeByRider = new Map();
let capacityViolations = 0;
let simulatorError;
const deliveryTasks = new Set();

try {
  await pingRiders();
  heartbeatTimer = setInterval(() => {
    void pingRiders().catch((error) => console.error(`Rider heartbeat failed: ${error.message}`));
  }, 5_000);

  await mapLimit(Array.from({ length: orderCount }, (_, index) => index), 20, async (index) => {
    const customer = actors.customers[index % actors.customers.length];
    const restaurant = actors.restaurants[0];
    const order = await request("/api/orders", {
      method: "POST",
      token: customer.token,
      headers: { "idempotency-key": randomUUID() },
      body: {
        restaurant_id: restaurant.id,
        total: Number((5 + (index % 50) * 0.5).toFixed(2))
      }
    });
    orders[index] = order;
    await signPayment(order);
    await request(`/api/orders/${order.id}/status`, {
      method: "POST",
      token: restaurant.token,
      body: { status: "ACCEPTED" }
    });
    await request(`/api/orders/${order.id}/status`, {
      method: "POST",
      token: restaurant.token,
      body: { status: "READY" }
    });
  });
  console.log(`Created, paid, and queued ${orders.length} orders in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`);

  while (completedOrderIds.size < orderCount && Date.now() - startedAt < timeoutMs) {
    if (!processingOffers) {
      processingOffers = true;
      try {
        await mapLimit(actors.riders, 100, async (rider) => {
          const response = await request(`/api/riders/${rider.id}/offers`, { token: rider.token });
          const freshOffers = response.offers.filter((offer) => !acceptedOfferIds.has(offer.offer_id));
          for (const offer of freshOffers) {
            try {
              await request(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
                method: "POST",
                token: rider.token
              });
              acceptedOfferIds.add(offer.offer_id);
              await request(`/api/orders/${offer.order_id}/status`, {
                method: "POST",
                token: rider.token,
                body: { status: "PICKED_UP" }
              });
              const active = (activeByRider.get(rider.id) ?? 0) + 1;
              activeByRider.set(rider.id, active);
              if (active > rider.capacity) capacityViolations++;
              const deliveryTask = (async () => {
                if (deliveryMs) await new Promise((resolve) => setTimeout(resolve, deliveryMs));
                await request(`/api/orders/${offer.order_id}/status`, {
                  method: "POST",
                  token: rider.token,
                  body: { status: "DELIVERED" }
                });
                completedOrderIds.add(offer.order_id);
                activeByRider.set(rider.id, Math.max(0, (activeByRider.get(rider.id) ?? 1) - 1));
              })().catch((error) => {
                simulatorError = error;
              }).finally(() => deliveryTasks.delete(deliveryTask));
              deliveryTasks.add(deliveryTask);
            } catch (error) {
              if (error.message.includes("offer_expired") || error.message.includes("409")) {
                acceptedOfferIds.delete(offer.offer_id);
                continue;
              }
              throw error;
            }
          }
        });
      } finally {
        processingOffers = false;
      }
    }
    if (simulatorError) throw simulatorError;
    if (completedOrderIds.size < orderCount) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  await Promise.all(deliveryTasks);
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  const assignedCount = completedOrderIds.size;
  console.log(`Completed ${assignedCount}/${orderCount} deliveries with ${riderCount} riders in ${elapsedSeconds.toFixed(1)}s.`);
  console.log(`Accepted offers: ${acceptedOfferIds.size}; capacity violations: ${capacityViolations}.`);
  if (assignedCount !== orderCount || capacityViolations > 0) {
    console.error("Some orders were not delivered before the simulator timeout.");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Simulator failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  clearInterval(heartbeatTimer);
}
