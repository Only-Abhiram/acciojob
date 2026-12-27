import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorId, allowRoles } from "../auth.js";
import { pool } from "../db.js";
import { HttpError } from "../errors.js";
import { redis } from "../redis.js";
import { getTransitionError, type MutableOrderStatus } from "../domain/order-state.js";

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  total: z.number().finite().nonnegative(),
  delivery: z.object({
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional()
  }).optional()
});

const statusSchema = z.object({
  status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"])
});

type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  total: string;
  status: MutableOrderStatus;
  paid_at: Date | null;
  rider_id: string | null;
  delivery_lat: number;
  delivery_lng: number;
};

function orderJson(row: OrderRow) {
  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    rider_id: row.rider_id,
    restaurant_id: row.restaurant_id
  };
}

export async function registerOrderRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/orders", {
    preHandler: allowRoles("customer"),
    schema: {
      tags: ["orders"],
      security: [{ bearerAuth: [] }],
      headers: { type: "object", required: ["idempotency-key"], properties: { "idempotency-key": { type: "string" } } },
      body: {
        type: "object",
        required: ["restaurant_id", "total"],
        properties: {
          restaurant_id: { type: "string", format: "uuid" },
          total: { type: "number", minimum: 0 },
          delivery: { type: "object", properties: { lat: { type: "number" }, lng: { type: "number" } } }
        }
      }
    }
  }, async (request, reply) => {
    const body = createOrderSchema.parse(request.body);
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 1 || key.length > 200) {
      throw new HttpError(400, "invalid_idempotency_key", "Provide a valid Idempotency-Key header");
    }
    const customerId = actorId(request);
    const fingerprint = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${customerId}:${key}`]);
      const previous = await client.query<{ order_id: string; payload_hash: string }>(
        "SELECT order_id, payload_hash FROM idempotency_keys WHERE customer_id = $1 AND key = $2",
        [customerId, key]
      );
      if (previous.rows[0]) {
        if (previous.rows[0].payload_hash !== fingerprint) {
          throw new HttpError(409, "idempotency_conflict", "This key was already used with a different request");
        }
        const existing = await client.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [previous.rows[0].order_id]);
        await client.query("COMMIT");
        return reply.code(200).send(orderJson(existing.rows[0]!));
      }
      const restaurant = await client.query<{ role: string }>(
        "SELECT role FROM actors WHERE id = $1",
        [body.restaurant_id]
      );
      if (restaurant.rows[0]?.role !== "restaurant") {
        throw new HttpError(400, "invalid_restaurant", "restaurant_id must refer to a restaurant");
      }
      const customer = await client.query<{ lat: number | null; lng: number | null }>(
        "SELECT lat, lng FROM actors WHERE id = $1",
        [customerId]
      );
      const lat = body.delivery?.lat ?? customer.rows[0]?.lat ?? 0;
      const lng = body.delivery?.lng ?? customer.rows[0]?.lng ?? 0;
      const inserted = await client.query<OrderRow>(
        `INSERT INTO orders (customer_id, restaurant_id, total, delivery_lat, delivery_lng)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [customerId, body.restaurant_id, body.total, lat, lng]
      );
      const order = inserted.rows[0];
      if (!order) throw new Error("Failed to create order");
      await client.query(
        "INSERT INTO idempotency_keys (customer_id, key, payload_hash, order_id) VALUES ($1, $2, $3, $4)",
        [customerId, key, fingerprint, order.id]
      );
      await client.query(
        "INSERT INTO order_status_events (order_id, to_status, changed_by) VALUES ($1, 'PLACED', $2)",
        [order.id, customerId]
      );
      await client.query("COMMIT");
      return reply.code(201).send(orderJson(order));
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  app.post("/api/orders/:id/status", {
    preHandler: allowRoles("customer", "restaurant", "rider", "admin"),
    schema: {
      tags: ["orders"],
      security: [{ bearerAuth: [] }],
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: { type: "object", required: ["status"], properties: { status: { type: "string" } } }
    }
  }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { status: nextStatus } = statusSchema.parse(request.body);
    const role = request.user.role;
    if (role === "customer" && nextStatus !== "CANCELLED") {
      throw new HttpError(403, "forbidden", "Customers can only cancel their own orders");
    }
    if (["ACCEPTED", "READY"].includes(nextStatus) && role !== "restaurant" && role !== "admin") {
      throw new HttpError(403, "forbidden", "Only the restaurant or admin can make this status change");
    }
    if (nextStatus === "CANCELLED" && !["customer", "restaurant", "admin"].includes(role)) {
      throw new HttpError(403, "forbidden", "Only the customer, restaurant, or admin can cancel this order");
    }
    if (["PICKED_UP", "DELIVERED"].includes(nextStatus) && role !== "rider" && role !== "admin") {
      throw new HttpError(403, "forbidden", "Only the assigned rider or admin can make this status change");
    }
    const client = await pool.connect();
    let status: string;
    let restaurantId: string;
    let riderId: string | null;
    try {
      await client.query("BEGIN");
      const result = await client.query<OrderRow>(
        "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
        [id]
      );
      const order = result.rows[0];
      if (!order) throw new HttpError(404, "order_not_found", "Order not found");
      if (role === "restaurant" && order.restaurant_id !== actorId(request)) {
        throw new HttpError(403, "forbidden", "This order belongs to another restaurant");
      }
      if (role === "customer" && order.customer_id !== actorId(request)) {
        throw new HttpError(403, "forbidden", "This order belongs to another customer");
      }
      if (role === "rider" && order.rider_id !== actorId(request)) {
        throw new HttpError(403, "forbidden", "This order is not assigned to you");
      }
      if (role === "customer" && order.status !== "PLACED") {
        throw new HttpError(409, "cancellation_closed", "Customers can cancel only before restaurant acceptance");
      }
      const transitionError = getTransitionError(
        order.status,
        nextStatus,
        order.paid_at !== null,
        order.rider_id !== null
      );
      if (transitionError) throw new HttpError(409, transitionError.code, transitionError.message);
      const updated = await client.query<OrderRow>(
        "UPDATE orders SET status = $1, rider_id = CASE WHEN $1 = 'CANCELLED'::order_status THEN NULL ELSE rider_id END, updated_at = now() WHERE id = $2 RETURNING *",
        [nextStatus, id]
      );
      status = updated.rows[0]!.status;
      restaurantId = order.restaurant_id;
      riderId = updated.rows[0]!.rider_id;
      await client.query(
        "INSERT INTO order_status_events (order_id, from_status, to_status, changed_by) VALUES ($1, $2, $3, $4)",
        [id, order.status, nextStatus, actorId(request)]
      );
      if (nextStatus === "READY") {
        await client.query("INSERT INTO dispatch_outbox (order_id) VALUES ($1)", [id]);
      }
      if (nextStatus === "CANCELLED") {
        await client.query(
          "UPDATE offers SET status = 'expired', responded_at = now() WHERE order_id = $1 AND status = 'offered'",
          [id]
        );
      }
      if (nextStatus === "DELIVERED" || nextStatus === "CANCELLED") {
        await client.query(
          "UPDATE assignments SET status = CASE WHEN $2 = 'DELIVERED' THEN 'completed' ELSE 'released' END WHERE order_id = $1 AND status IN ('reserved', 'active')",
          [id, nextStatus]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    await redis.publish(`order:${id}:events`, JSON.stringify({ type: "status", status }));
    return { id, status, restaurant_id: restaurantId, rider_id: riderId };
  });

  app.get("/api/orders/:id", {
    preHandler: allowRoles("customer", "restaurant", "rider", "admin"),
    schema: {
      tags: ["orders"],
      security: [{ bearerAuth: [] }],
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } }
    }
  }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const result = await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);
    const order = result.rows[0];
    if (!order) throw new HttpError(404, "order_not_found", "Order not found");
    const role = request.user.role;
    const userId = actorId(request);
    if (
      (role === "customer" && order.customer_id !== userId) ||
      (role === "restaurant" && order.restaurant_id !== userId) ||
      (role === "rider" && order.rider_id !== userId)
    ) throw new HttpError(403, "forbidden", "You cannot view this order");
    return orderJson(order);
  });

  app.get("/api/orders/:id/track", {
    preHandler: allowRoles("customer", "restaurant", "rider", "admin"),
    schema: {
      tags: ["tracking"],
      security: [{ bearerAuth: [] }],
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } }
    }
  }, async (request, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const result = await pool.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);
    const order = result.rows[0];
    if (!order) throw new HttpError(404, "order_not_found", "Order not found");
    const role = request.user.role;
    const userId = actorId(request);
    if (
      (role === "customer" && order.customer_id !== userId) ||
      (role === "restaurant" && order.restaurant_id !== userId) ||
      (role === "rider" && order.rider_id !== userId)
    ) throw new HttpError(403, "forbidden", "You cannot track this order");

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive"
    });
    const sendUpdate = async () => {
      const current = await pool.query<{ status: string; rider_id: string | null; delivery_lat: number; delivery_lng: number }>(
        "SELECT status, rider_id, delivery_lat, delivery_lng FROM orders WHERE id = $1",
        [id]
      );
      const row = current.rows[0];
      if (!row) return;
      let location: { lat: number; lng: number } | null = null;
      if (row.rider_id && await redis.exists(`rider:online:${row.rider_id}`)) {
        const coordinates = await redis.geopos("riders:locations", row.rider_id);
        const point = coordinates[0];
        if (point?.[0] && point[1]) location = { lng: Number(point[0]), lat: Number(point[1]) };
      }
      let distanceKm: number | null = null;
      if (location) {
        const radians = (degrees: number) => degrees * Math.PI / 180;
        const latDelta = radians(row.delivery_lat - location.lat);
        const lngDelta = radians(row.delivery_lng - location.lng);
        const haversine = Math.sin(latDelta / 2) ** 2
          + Math.cos(radians(location.lat)) * Math.cos(radians(row.delivery_lat))
          * Math.sin(lngDelta / 2) ** 2;
        distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
      }
      const data = {
        order_id: id,
        status: row.status,
        rider_location: location,
        eta_minutes: distanceKm === null ? null : Math.max(1, Math.ceil(distanceKm / 0.35 * 60))
      };
      reply.raw.write(`event: update\ndata: ${JSON.stringify(data)}\n\n`);
      if (row.status === "DELIVERED" || row.status === "CANCELLED") {
        clearInterval(timer);
        reply.raw.end();
      }
    };
    const timer = setInterval(() => {
      void sendUpdate().catch((error: unknown) => app.log.error(error));
    }, 2000);
    reply.raw.on("close", () => clearInterval(timer));
    await sendUpdate();
  });
}
