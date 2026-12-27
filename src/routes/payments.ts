import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { pool } from "../db.js";
import { HttpError } from "../errors.js";

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.literal("payment.succeeded"),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().finite().nonnegative()
  })
});

export async function registerPaymentRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/payments/webhook", {
    config: { rawBody: true },
    schema: {
      tags: ["payments"],
      headers: { type: "object", required: ["x-signature"], properties: { "x-signature": { type: "string" } } },
      body: {
        type: "object",
        required: ["id", "type", "data"],
        properties: {
          id: { type: "string" },
          type: { type: "string", enum: ["payment.succeeded"] },
          data: {
            type: "object",
            required: ["order_id", "amount"],
            properties: { order_id: { type: "string", format: "uuid" }, amount: { type: "number" } }
          }
        }
      }
    }
  }, async (request) => {
    const rawBody = request.rawBody;
    if (!rawBody) throw new HttpError(400, "invalid_webhook", "Raw request body is unavailable");
    const signature = request.headers["x-signature"];
    const match = typeof signature === "string" ? /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(signature) : null;
    if (!match) throw new HttpError(401, "invalid_signature", "Webhook signature is missing or malformed");
    const timestamp = Number(match[1]);
    if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) {
      throw new HttpError(401, "stale_signature", "Webhook signature timestamp is outside the allowed window");
    }
    const expected = createHmac("sha256", config.PAYMENT_WEBHOOK_SECRET)
      .update(`${match[1]}.`)
      .update(rawBody)
      .digest();
    const supplied = Buffer.from(match[2]!, "hex");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new HttpError(401, "invalid_signature", "Webhook signature verification failed");
    }

    const event = webhookSchema.parse(request.body);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const orderResult = await client.query<{ total: string; status: string }>(
        "SELECT total, status FROM orders WHERE id = $1 FOR UPDATE",
        [event.data.order_id]
      );
      const order = orderResult.rows[0];
      if (!order) throw new HttpError(404, "order_not_found", "Order not found");
      if (Number(order.total) !== event.data.amount) {
        throw new HttpError(400, "amount_mismatch", "Payment amount does not match the order total");
      }
      const inserted = await client.query(
        `INSERT INTO payment_events (event_id, order_id, amount)
         VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
        [event.id, event.data.order_id, event.data.amount]
      );
      if (!inserted.rowCount) {
        throw new HttpError(409, "duplicate_event", "This payment event has already been processed");
      }
      await client.query(
        "UPDATE orders SET paid_at = COALESCE(paid_at, now()), updated_at = now() WHERE id = $1",
        [event.data.order_id]
      );
      await client.query("COMMIT");
      return { received: true };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
}
