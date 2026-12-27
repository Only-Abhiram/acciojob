import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { pool } from "../db.js";
import { redis } from "../redis.js";

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(1000),
  restaurants: z.number().int().min(0).max(1000),
  customers: z.number().int().min(0).max(1000),
  near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  rider_capacity: z.number().int().positive().max(100)
});

type CreatedActor = { id: string; token: string; capacity?: number };

export async function registerEvalRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/eval/actors", {
    schema: {
      tags: ["evaluation"],
      body: {
        type: "object",
        required: ["riders", "restaurants", "customers", "near", "rider_capacity"],
        properties: {
          riders: { type: "integer", minimum: 0 },
          restaurants: { type: "integer", minimum: 0 },
          customers: { type: "integer", minimum: 0 },
          near: {
            type: "object",
            required: ["lat", "lng"],
            properties: { lat: { type: "number" }, lng: { type: "number" } }
          },
          rider_capacity: { type: "integer", minimum: 1 }
        }
      }
    }
  }, async (request, reply) => {
    if (config.ENABLE_EVAL_ACTORS !== "true") {
      return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
    }
    const input = actorsSchema.parse(request.body);
    const client = await pool.connect();
    const riders: CreatedActor[] = [];
    const restaurants: CreatedActor[] = [];
    const customers: CreatedActor[] = [];
    const riderLocations: Array<{ id: string; lat: number; lng: number }> = [];
    try {
      await client.query("BEGIN");
      const create = async (role: "rider" | "restaurant" | "customer"): Promise<CreatedActor> => {
        const lat = input.near.lat + (Math.random() - 0.5) * 0.01;
        const lng = input.near.lng + (Math.random() - 0.5) * 0.01;
        const result = await client.query<{ id: string }>(
          "INSERT INTO actors (role, lat, lng) VALUES ($1, $2, $3) RETURNING id",
          [role, lat, lng]
        );
        const id = result.rows[0]!.id;
        let capacity: number | undefined;
        if (role === "rider") {
          capacity = input.rider_capacity;
          await client.query("INSERT INTO riders (actor_id, capacity) VALUES ($1, $2)", [id, capacity]);
          riderLocations.push({ id, lat, lng });
        }
        const token = app.jwt.sign({ role, sub: id }, { expiresIn: "12h" });
        return capacity === undefined ? { id, token } : { id, token, capacity };
      };
      for (let i = 0; i < input.riders; i++) riders.push(await create("rider"));
      for (let i = 0; i < input.restaurants; i++) restaurants.push(await create("restaurant"));
      for (let i = 0; i < input.customers; i++) customers.push(await create("customer"));
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (riderLocations.length) {
      const pipeline = redis.pipeline();
      for (const rider of riderLocations) {
        pipeline.geoadd("riders:locations", rider.lng, rider.lat, rider.id);
        pipeline.set(`rider:online:${rider.id}`, "1", "EX", 60);
      }
      await pipeline.exec();
    }
    return { riders, restaurants, customers };
  });
}
