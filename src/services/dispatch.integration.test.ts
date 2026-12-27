import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate, pool } from "../db.js";
import { dispatchQueue, redis } from "../redis.js";
import { dispatchOrder } from "./dispatch.js";

const near = { lat: 47.61, lng: -122.33 };
let actorIds: string[] = [];
let orderIds: string[] = [];

async function createFixture(riderCount: number, capacity: number, orderCount: number): Promise<string[]> {
  const client = await pool.connect();
  const riderIds: string[] = [];
  try {
    await client.query("BEGIN");
    const customer = await client.query<{ id: string }>(
      "INSERT INTO actors (role, lat, lng) VALUES ('customer', $1, $2) RETURNING id",
      [near.lat, near.lng]
    );
    const restaurant = await client.query<{ id: string }>(
      "INSERT INTO actors (role, lat, lng) VALUES ('restaurant', $1, $2) RETURNING id",
      [near.lat, near.lng]
    );
    actorIds.push(customer.rows[0]!.id, restaurant.rows[0]!.id);
    for (let index = 0; index < riderCount; index++) {
      const rider = await client.query<{ id: string }>(
        "INSERT INTO actors (role, lat, lng) VALUES ('rider', $1, $2) RETURNING id",
        [near.lat, near.lng]
      );
      const riderId = rider.rows[0]!.id;
      actorIds.push(riderId);
      riderIds.push(riderId);
      await client.query("INSERT INTO riders (actor_id, capacity) VALUES ($1, $2)", [riderId, capacity]);
    }
    for (let index = 0; index < orderCount; index++) {
      const order = await client.query<{ id: string }>(
        `INSERT INTO orders (customer_id, restaurant_id, total, status, delivery_lat, delivery_lng)
         VALUES ($1, $2, 20, 'READY', $3, $4) RETURNING id`,
        [customer.rows[0]!.id, restaurant.rows[0]!.id, near.lat, near.lng]
      );
      orderIds.push(order.rows[0]!.id);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const pipeline = redis.pipeline();
  for (const riderId of riderIds) {
    pipeline.geoadd("riders:locations", near.lng, near.lat, riderId);
    pipeline.set(`rider:online:${riderId}`, "1", "EX", 60);
  }
  await pipeline.exec();
  return [...orderIds];
}

async function cleanup(): Promise<void> {
  const offers = orderIds.length
    ? await pool.query<{ id: string }>("SELECT id FROM offers WHERE order_id = ANY($1::uuid[])", [orderIds])
    : { rows: [] };
  for (const offer of offers.rows) {
    const job = await dispatchQueue.getJob(`timeout-${offer.id}`);
    if (job) await job.remove();
  }
  if (orderIds.length) {
    await pool.query("DELETE FROM assignments WHERE order_id = ANY($1::uuid[])", [orderIds]);
    await pool.query("DELETE FROM offers WHERE order_id = ANY($1::uuid[])", [orderIds]);
    await pool.query("DELETE FROM orders WHERE id = ANY($1::uuid[])", [orderIds]);
  }
  if (actorIds.length) {
    await redis.zrem("riders:locations", ...actorIds);
    await redis.del(...actorIds.map((id) => `rider:online:${id}`));
    await pool.query("DELETE FROM actors WHERE id = ANY($1::uuid[])", [actorIds]);
  }
  orderIds = [];
  actorIds = [];
}

beforeAll(async () => {
  await migrate();
});

afterEach(async () => {
  await cleanup();
});

afterAll(async () => {
  await dispatchQueue.close();
  await pool.end();
  await redis.quit();
});

describe("dispatch concurrency", () => {
  it("creates only one active offer when concurrent workers dispatch the same order", async () => {
    const [orderId] = await createFixture(1, 1, 1);
    await Promise.all(Array.from({ length: 8 }, () => dispatchOrder(orderId!)));

    const offers = await pool.query<{ count: string }>(
      "SELECT count(*) FROM offers WHERE order_id = $1 AND status = 'offered'",
      [orderId]
    );
    const reservations = await pool.query<{ count: string }>(
      "SELECT count(*) FROM assignments WHERE order_id = $1 AND status IN ('reserved', 'active')",
      [orderId]
    );
    expect(Number(offers.rows[0]?.count)).toBe(1);
    expect(Number(reservations.rows[0]?.count)).toBe(1);
  });

  it("reserves rider capacity across two orders being dispatched at once", async () => {
    const [firstOrder, secondOrder] = await createFixture(2, 1, 2);
    await Promise.all([dispatchOrder(firstOrder!), dispatchOrder(secondOrder!)]);

    const assignments = await pool.query<{ order_id: string; rider_id: string }>(
      `SELECT order_id, rider_id FROM assignments
       WHERE order_id = ANY($1::uuid[]) AND status IN ('reserved', 'active')`,
      [[firstOrder, secondOrder]]
    );
    expect(assignments.rows).toHaveLength(2);
    expect(new Set(assignments.rows.map((assignment) => assignment.rider_id)).size).toBe(2);

    const assignedRiderIds = [...new Set(assignments.rows.map((assignment) => assignment.rider_id))];
    const capacities = await pool.query<{ capacity: number; assigned: string }>(
      `SELECT riders.capacity, count(assignments.id) AS assigned
       FROM riders
       LEFT JOIN assignments ON assignments.rider_id = riders.actor_id
         AND assignments.status IN ('reserved', 'active')
       WHERE riders.actor_id = ANY($1::uuid[])
       GROUP BY riders.actor_id`,
      [assignedRiderIds]
    );
    expect(capacities.rows.every((row) => Number(row.assigned) <= row.capacity)).toBe(true);
  });
});
