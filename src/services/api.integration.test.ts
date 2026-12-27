import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import type { Worker as BullWorker } from "bullmq";
import { AIMessageChunk, ToolMessage } from "@langchain/core/messages";
import type { SupportModelFactory } from "./support-agent.js";

process.env.ENABLE_EVAL_ACTORS = "true";

const { buildApp } = await import("../app.js");
const { migrate, pool } = await import("../db.js");
const { dispatchQueue, redis } = await import("../redis.js");
const { Worker: BullMqWorker } = await import("bullmq");
const { dispatchOrder, expireDueOffers, expireOffer, publishPendingDispatches } = await import("./dispatch.js");

let app: Awaited<ReturnType<typeof buildApp>>;
let worker: BullWorker<{ orderId?: string; offerId?: string }>;
let actorIds: string[] = [];
let orderId: string | undefined;
let additionalOrderIds: string[] = [];
const idempotencyKey = randomUUID();
const paymentEventId = randomUUID();
const supportToolCalls: string[] = [];

const supportModelFactory: SupportModelFactory = (tools) => ({
  invoke: async (messages) => {
    if (messages[messages.length - 1] instanceof ToolMessage) {
      return new AIMessageChunk({ content: "The tool result contains the answer." });
    }
    const question = String(messages.find((message) => message.getType() === "human")?.content ?? "").toLowerCase();
    const name = question.includes("late") || question.includes("delay")
      ? "classify_delay_reason"
      : "get_order_snapshot";
    if (!tools.some((supportTool) => supportTool.name === name)) {
      throw new Error(`Tool ${name} was not offered to the model`);
    }
    supportToolCalls.push(name);
    return new AIMessageChunk({
      content: "",
      tool_calls: [{ name, args: {}, id: randomUUID() }]
    });
  }
});

async function cleanup(): Promise<void> {
  const orderIds = [orderId, ...additionalOrderIds].filter((id): id is string => id !== undefined);
  if (orderIds.length) {
    const found = await pool.query<{ id: string }>("SELECT id FROM offers WHERE order_id = ANY($1::uuid[])", [orderIds]);
    for (const offer of found.rows) {
      const job = await dispatchQueue.getJob(`timeout-${offer.id}`);
      if (job) await job.remove();
    }
    await pool.query("DELETE FROM assignments WHERE order_id = ANY($1::uuid[])", [orderIds]);
    await pool.query("DELETE FROM offers WHERE order_id = ANY($1::uuid[])", [orderIds]);
    await pool.query("DELETE FROM payment_events WHERE order_id = ANY($1::uuid[])", [orderIds]);
    await pool.query("DELETE FROM support_delay_reasons WHERE order_id = ANY($1::uuid[])", [orderIds]);
    await pool.query("DELETE FROM orders WHERE id = ANY($1::uuid[])", [orderIds]);
    orderId = undefined;
    additionalOrderIds = [];
  }
  if (actorIds.length) {
    await redis.zrem("riders:locations", ...actorIds);
    await redis.del(...actorIds.map((id) => `rider:online:${id}`));
    await pool.query("DELETE FROM actors WHERE id = ANY($1::uuid[])", [actorIds]);
    actorIds = [];
  }
}

beforeAll(async () => {
  await migrate();
  app = await buildApp({ supportModelFactory });
  worker = new BullMqWorker<{ orderId?: string; offerId?: string }>(
    "dispatch",
    async (job) => {
      if (job.name === "offer-timeout") return expireOffer(String(job.data.offerId));
      if (job.name === "sweep-expired-offers") return expireDueOffers();
      return dispatchOrder(String(job.data.orderId));
    },
    { connection: redis, concurrency: 4 }
  );
  await worker.waitUntilReady();
});

afterAll(async () => {
  await cleanup();
  await worker.close();
  await app.close();
  await dispatchQueue.close();
  await pool.end();
  await redis.quit();
});

describe("order API integration", () => {
  it("creates, pays, dispatches, accepts, and completes an order", async () => {
    const unauthorized = await app.inject({
      method: "GET",
      url: `/api/orders/${randomUUID()}`
    });
    expect(unauthorized.statusCode).toBe(401);
    const missingRoute = await app.inject({ method: "GET", url: "/api/not-a-route" });
    expect(missingRoute.statusCode).toBe(404);
    expect(missingRoute.json()).toMatchObject({ error: { code: "not_found" } });

    const actorsResponse = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: {
        riders: 2,
        restaurants: 2,
        customers: 2,
        near: { lat: 47.61, lng: -122.33 },
        rider_capacity: 1
      }
    });
    expect(actorsResponse.statusCode).toBe(200);
    const actors = actorsResponse.json<{
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>();
    actorIds = [
      ...actors.riders.map((actor) => actor.id),
      ...actors.restaurants.map((actor) => actor.id),
      ...actors.customers.map((actor) => actor.id)
    ];

    const createOrder = () => app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        "idempotency-key": idempotencyKey
      },
      payload: { restaurant_id: actors.restaurants[0]!.id, total: 19.95 }
    });
    const firstOrderResponse = await createOrder();
    expect(firstOrderResponse.statusCode).toBe(201);
    const firstOrder = firstOrderResponse.json<{ id: string; status: string; total: number }>();
    orderId = firstOrder.id;
    expect(firstOrder).toMatchObject({ status: "PLACED", total: 19.95 });

    const anotherCustomerView = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${actors.customers[1]!.token}` }
    });
    expect(anotherCustomerView.statusCode).toBe(403);
    const anotherRestaurantAccept = await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[1]!.token}` },
      payload: { status: "ACCEPTED" }
    });
    expect(anotherRestaurantAccept.statusCode).toBe(403);
    const conflictingRetry = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        "idempotency-key": idempotencyKey
      },
      payload: { restaurant_id: actors.restaurants[0]!.id, total: 20 }
    });
    expect(conflictingRetry.statusCode).toBe(409);

    const validLocation = await app.inject({
      method: "POST",
      url: `/api/riders/${actors.riders[0]!.id}/location`,
      headers: { authorization: `Bearer ${actors.riders[0]!.token}` },
      payload: { lat: 47.61, lng: -122.33 }
    });
    expect(validLocation.statusCode).toBe(200);
    const crossRiderLocation = await app.inject({
      method: "POST",
      url: `/api/riders/${actors.riders[1]!.id}/location`,
      headers: { authorization: `Bearer ${actors.riders[0]!.token}` },
      payload: { lat: 47.61, lng: -122.33 }
    });
    expect(crossRiderLocation.statusCode).toBe(403);

    const cancellationResponse = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${actors.customers[1]!.token}`,
        "idempotency-key": randomUUID()
      },
      payload: { restaurant_id: actors.restaurants[0]!.id, total: 8 }
    });
    const cancellationOrder = cancellationResponse.json<{ id: string }>();
    additionalOrderIds.push(cancellationOrder.id);
    const cancellation = await app.inject({
      method: "POST",
      url: `/api/orders/${cancellationOrder.id}/status`,
      headers: { authorization: `Bearer ${actors.customers[1]!.token}` },
      payload: { status: "CANCELLED" }
    });
    expect(cancellation.statusCode).toBe(200);
    expect(cancellation.json()).toMatchObject({ id: cancellationOrder.id, status: "CANCELLED" });

    const duplicateOrderResponse = await createOrder();
    expect(duplicateOrderResponse.statusCode).toBe(200);
    expect(duplicateOrderResponse.json<{ id: string }>().id).toBe(orderId);

    const restaurantAuth = { authorization: `Bearer ${actors.restaurants[0]!.token}` };
    const acceptBeforePayment = await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: restaurantAuth,
      payload: { status: "ACCEPTED" }
    });
    expect(acceptBeforePayment.statusCode).toBe(409);
    expect(acceptBeforePayment.json().error.code).toBe("payment_required");
    const skippedTransition = await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: restaurantAuth,
      payload: { status: "READY" }
    });
    expect(skippedTransition.statusCode).toBe(409);
    expect(skippedTransition.json().error.code).toBe("invalid_transition");

    const eventBody = JSON.stringify({
      id: paymentEventId,
      type: "payment.succeeded",
      data: { order_id: orderId, amount: 19.95 }
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test")
      .update(`${timestamp}.${eventBody}`)
      .digest("hex");
    const payment = () => app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": `t=${timestamp},v1=${signature}`
      },
      payload: eventBody
    });
    const forgedPayment = await app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": `t=${timestamp},v1=${"0".repeat(64)}`
      },
      payload: eventBody
    });
    expect(forgedPayment.statusCode).toBe(401);
    expect((await payment()).statusCode).toBe(200);
    expect((await payment()).statusCode).toBe(409);
    const eventCount = await pool.query<{ count: string }>(
      "SELECT count(*) FROM payment_events WHERE event_id = $1",
      [paymentEventId]
    );
    expect(Number(eventCount.rows[0]?.count)).toBe(1);

    const accepted = await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: restaurantAuth,
      payload: { status: "ACCEPTED" }
    });
    expect(accepted.statusCode).toBe(200);
    const ready = await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: restaurantAuth,
      payload: { status: "READY" }
    });
    expect(ready.statusCode).toBe(200);
    await pool.query(
      "UPDATE order_status_events SET created_at = now() - interval '45 minutes' WHERE order_id = $1",
      [orderId]
    );
    expect(await publishPendingDispatches()).toBe(1);
    const lateSupport = await app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        "content-type": "application/json"
      },
      payload: { order_id: orderId, question: "Why is my order late?" }
    });
    expect(lateSupport.statusCode).toBe(200);
    expect(lateSupport.json()).toMatchObject({
      order_id: orderId,
      status: "READY",
      delay_reason: "awaiting_rider_assignment",
      is_late: true
    });
    expect(supportToolCalls).toContain("classify_delay_reason");
    const delayRecord = await pool.query<{ count: string }>(
      "SELECT count(*) FROM support_delay_reasons WHERE order_id = $1 AND reason = 'awaiting_rider_assignment'",
      [orderId]
    );
    expect(Number(delayRecord.rows[0]?.count)).toBe(1);

    let acceptedOffer: { riderId: string; offerId: string } | undefined;
    for (let attempt = 0; attempt < 40 && !acceptedOffer; attempt++) {
      for (const rider of actors.riders) {
        const offers = await app.inject({
          method: "GET",
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` }
        });
        const offer = offers.json<{ offers: Array<{ offer_id: string; order_id: string }> }>()
          .offers.find((item) => item.order_id === orderId);
        if (offer) {
          acceptedOffer = { riderId: rider.id, offerId: offer.offer_id };
          break;
        }
      }
      if (!acceptedOffer) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(acceptedOffer).toBeDefined();

    const expiredOffer = acceptedOffer!;
    await pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [expiredOffer.offerId]);
    const lateAccept = await app.inject({
      method: "POST",
      url: `/api/riders/${expiredOffer.riderId}/offers/${expiredOffer.offerId}/accept`,
      headers: {
        authorization: `Bearer ${actors.riders.find((candidate) => candidate.id === expiredOffer.riderId)!.token}`
      }
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe("offer_expired");

    acceptedOffer = undefined;
    for (let attempt = 0; attempt < 40 && !acceptedOffer; attempt++) {
      for (const candidate of actors.riders) {
        const offers = await app.inject({
          method: "GET",
          url: `/api/riders/${candidate.id}/offers`,
          headers: { authorization: `Bearer ${candidate.token}` }
        });
        const offer = offers.json<{ offers: Array<{ offer_id: string; order_id: string }> }>()
          .offers.find((item) => item.order_id === orderId);
        if (offer) {
          acceptedOffer = { riderId: candidate.id, offerId: offer.offer_id };
          break;
        }
      }
      if (!acceptedOffer) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(acceptedOffer).toBeDefined();
    expect(acceptedOffer!.riderId).not.toBe(expiredOffer.riderId);

    const rider = actors.riders.find((candidate) => candidate.id === acceptedOffer!.riderId)!;
    const acceptOffer = await app.inject({
      method: "POST",
      url: `/api/riders/${acceptedOffer!.riderId}/offers/${acceptedOffer!.offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` }
    });
    expect(acceptOffer.statusCode).toBe(200);
    expect((await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: "PICKED_UP" }
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: "DELIVERED" }
    })).statusCode).toBe(200);

    const finalOrder = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${actors.customers[0]!.token}` }
    });
    expect(finalOrder.json()).toMatchObject({ id: orderId, status: "DELIVERED", total: 19.95 });

    const tracking = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}/track`,
      headers: { authorization: `Bearer ${actors.customers[0]!.token}` }
    });
    expect(tracking.statusCode).toBe(200);
    expect(tracking.headers["content-type"]).toContain("text/event-stream");
    expect(tracking.body).toContain('"status":"DELIVERED"');
    const locationQuestion = await app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: {
        authorization: `Bearer ${actors.customers[0]!.token}`,
        "content-type": "application/json"
      },
      payload: { order_id: orderId, question: "Where is my order?" }
    });
    expect(locationQuestion.statusCode).toBe(200);
    expect(locationQuestion.json()).toMatchObject({ order_id: orderId, status: "DELIVERED" });
    expect(supportToolCalls).toContain("get_order_snapshot");
  }, 20_000);
});
