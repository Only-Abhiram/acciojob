import { randomUUID } from "node:crypto";
import { pool } from "../db.js";
import { config } from "../config.js";
import { dispatchQueue, redis } from "../redis.js";
import { HttpError } from "../errors.js";

type DispatchOrder = {
  id: string;
  status: string;
  rider_id: string | null;
  delivery_lat: number;
  delivery_lng: number;
};

async function enqueueDispatch(orderId: string, delay = 0): Promise<void> {
  await dispatchQueue.add(
    "dispatch-order",
    { orderId },
    { delay, jobId: `dispatch-${orderId}-${randomUUID()}`, removeOnComplete: true }
  );
}

export async function dispatchOrder(orderId: string): Promise<void> {
  const orderResult = await pool.query<DispatchOrder>(
    "SELECT id, status, rider_id, delivery_lat, delivery_lng FROM orders WHERE id = $1",
    [orderId]
  );
  const order = orderResult.rows[0];
  if (!order || order.status !== "READY" || order.rider_id) return;

  const nearby = await redis.call(
    "GEOSEARCH",
    "riders:locations",
    "FROMLONLAT",
    String(order.delivery_lng),
    String(order.delivery_lat),
    "BYRADIUS",
    String(config.DISPATCH_RADIUS_KM),
    "km",
    "ASC",
    "COUNT",
    "100"
  );
  const candidateIds = Array.isArray(nearby)
    ? nearby.filter((id): id is string => typeof id === "string")
    : [];
  const online = await Promise.all(
    candidateIds.map(async (id) => (await redis.exists(`rider:online:${id}`)) === 1 ? id : null)
  );
  const riderIds = online.filter((id): id is string => id !== null);

  const history = await pool.query<{ rider_id: string }>(
    "SELECT DISTINCT rider_id FROM offers WHERE order_id = $1",
    [orderId]
  );
  const alreadyTried = new Set(history.rows.map((row) => row.rider_id));
  const untriedRiders = riderIds.filter((riderId) => !alreadyTried.has(riderId));
  const candidates = untriedRiders.length > 0 ? untriedRiders : riderIds;
  let offered = false;

  for (const riderId of candidates) {
    const client = await pool.connect();
    let offerId: string | undefined;
    try {
      await client.query("BEGIN");
      const lockedOrder = await client.query<DispatchOrder>(
        "SELECT id, status, rider_id, delivery_lat, delivery_lng FROM orders WHERE id = $1 FOR UPDATE",
        [orderId]
      );
      const current = lockedOrder.rows[0];
      if (!current || current.status !== "READY" || current.rider_id) {
        await client.query("COMMIT");
        return;
      }
      const openOffer = await client.query(
        "SELECT 1 FROM offers WHERE order_id = $1 AND status = 'offered' LIMIT 1",
        [orderId]
      );
      if (openOffer.rowCount) {
        await client.query("COMMIT");
        return;
      }
      const riderResult = await client.query<{ capacity: number }>(
        "SELECT capacity FROM riders WHERE actor_id = $1 FOR UPDATE",
        [riderId]
      );
      const rider = riderResult.rows[0];
      if (!rider) {
        await client.query("COMMIT");
        continue;
      }
      const activeCount = await client.query<{ count: string }>(
        "SELECT count(*) FROM assignments WHERE rider_id = $1 AND status IN ('reserved', 'active')",
        [riderId]
      );
      if (Number(activeCount.rows[0]?.count ?? 0) >= rider.capacity) {
        await client.query("COMMIT");
        continue;
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'offered', now() + interval '30 seconds')
         RETURNING id`,
        [orderId, riderId]
      );
      offerId = inserted.rows[0]?.id;
      if (!offerId) throw new Error("Failed to create dispatch offer");
      await client.query(
        "INSERT INTO assignments (order_id, rider_id, offer_id, status) VALUES ($1, $2, $3, 'reserved')",
        [orderId, riderId, offerId]
      );
      await client.query("COMMIT");
      offered = true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    if (offerId) {
      await dispatchQueue.add(
        "offer-timeout",
        { offerId },
        { delay: 30_000, jobId: `timeout-${offerId}`, removeOnComplete: true }
      );
      return;
    }
  }

  if (!offered) await enqueueDispatch(orderId, 10_000);
}

export async function acceptOffer(offerId: string, riderId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const offerInfo = await client.query<{ order_id: string }>(
      "SELECT order_id FROM offers WHERE id = $1",
      [offerId]
    );
    const orderId = offerInfo.rows[0]?.order_id;
    if (!orderId) throw new HttpError(404, "offer_not_found", "Offer not found");
    const orderResult = await client.query<DispatchOrder>(
      "SELECT id, status, rider_id, delivery_lat, delivery_lng FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    const order = orderResult.rows[0];
    const offerResult = await client.query<{ rider_id: string; status: string; expires_at: Date }>(
      "SELECT rider_id, status, expires_at FROM offers WHERE id = $1 FOR UPDATE",
      [offerId]
    );
    const offer = offerResult.rows[0];
    if (!order || !offer || offer.rider_id !== riderId) {
      throw new HttpError(404, "offer_not_found", "Offer not found");
    }
    if (offer.status !== "offered" || offer.expires_at.getTime() <= Date.now()) {
      if (offer.status === "offered") {
        await client.query("UPDATE offers SET status = 'expired', responded_at = now() WHERE id = $1", [offerId]);
        await client.query("UPDATE assignments SET status = 'released' WHERE offer_id = $1", [offerId]);
      }
      await client.query("COMMIT");
      await enqueueDispatch(orderId);
      throw new HttpError(409, "offer_expired", "This offer is no longer available");
    }
    if (order.status !== "READY" || order.rider_id) {
      throw new HttpError(409, "order_unavailable", "This order is no longer available");
    }
    await client.query("UPDATE offers SET status = 'accepted', responded_at = now() WHERE id = $1", [offerId]);
    await client.query("UPDATE assignments SET status = 'active' WHERE offer_id = $1", [offerId]);
    await client.query("UPDATE orders SET rider_id = $1, updated_at = now() WHERE id = $2", [riderId, orderId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function expireOffer(offerId: string): Promise<void> {
  const lookup = await pool.query<{ order_id: string }>("SELECT order_id FROM offers WHERE id = $1", [offerId]);
  const orderId = lookup.rows[0]?.order_id;
  if (!orderId) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    const offer = await client.query<{ status: string; expires_at: Date }>(
      "SELECT status, expires_at FROM offers WHERE id = $1 FOR UPDATE",
      [offerId]
    );
    const row = offer.rows[0];
    if (row?.status === "offered" && row.expires_at.getTime() <= Date.now()) {
      await client.query("UPDATE offers SET status = 'expired', responded_at = now() WHERE id = $1", [offerId]);
      await client.query("UPDATE assignments SET status = 'released' WHERE offer_id = $1", [offerId]);
      await client.query("COMMIT");
      await enqueueDispatch(orderId);
      return;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function expireDueOffers(): Promise<void> {
  const due = await pool.query<{ id: string }>(
    "SELECT id FROM offers WHERE status = 'offered' AND expires_at <= now() ORDER BY expires_at LIMIT 100"
  );
  await Promise.all(due.rows.map((offer) => expireOffer(offer.id)));
}

export async function publishPendingDispatches(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pending = await client.query<{ id: string; order_id: string }>(
      `SELECT id, order_id FROM dispatch_outbox
       WHERE published_at IS NULL
       ORDER BY id
       FOR UPDATE SKIP LOCKED
       LIMIT 100`
    );
    for (const event of pending.rows) {
      await dispatchQueue.add(
        "dispatch-order",
        { orderId: event.order_id },
        { jobId: `dispatch-outbox-${event.id}` }
      );
      await client.query(
        "UPDATE dispatch_outbox SET published_at = now() WHERE id = $1",
        [event.id]
      );
    }
    await client.query("COMMIT");
    return pending.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
