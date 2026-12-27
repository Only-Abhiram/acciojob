import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorId, allowRoles } from "../auth.js";
import { pool } from "../db.js";
import { HttpError } from "../errors.js";
import { redis } from "../redis.js";
import { acceptOffer } from "../services/dispatch.js";

export async function registerRiderRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/riders/:id/location", {
    preHandler: allowRoles("rider"),
    schema: {
      tags: ["riders"],
      security: [{ bearerAuth: [] }],
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: {
        type: "object",
        required: ["lat", "lng"],
        properties: {
          lat: { type: "number", minimum: -90, maximum: 90 },
          lng: { type: "number", minimum: -180, maximum: 180 }
        }
      }
    }
  }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180)
    }).parse(request.body);
    if (id !== actorId(request)) throw new HttpError(403, "forbidden", "You can only update your own location");
    const rider = await pool.query("SELECT 1 FROM riders WHERE actor_id = $1", [id]);
    if (!rider.rowCount) throw new HttpError(404, "rider_not_found", "Rider not found");
    await redis.geoadd("riders:locations", body.lng, body.lat, id);
    await redis.set(`rider:online:${id}`, "1", "EX", 60);
    await redis.publish(`rider:${id}:location`, JSON.stringify(body));
    return { status: "ok" };
  });

  app.get("/api/riders/:id/offers", {
    preHandler: allowRoles("rider", "admin"),
    schema: {
      tags: ["riders"],
      security: [{ bearerAuth: [] }],
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      response: {
        200: {
          type: "object",
          properties: {
            offers: {
              type: "array",
              items: {
                type: "object",
                properties: { offer_id: { type: "string" }, order_id: { type: "string" } }
              }
            }
          }
        }
      }
    }
  }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    if (request.user.role !== "admin" && id !== actorId(request)) {
      throw new HttpError(403, "forbidden", "You can only view your own offers");
    }
    const result = await pool.query<{ id: string; order_id: string }>(
      "SELECT id, order_id FROM offers WHERE rider_id = $1 AND status = 'offered' AND expires_at > now() ORDER BY created_at",
      [id]
    );
    return { offers: result.rows.map((offer) => ({ offer_id: offer.id, order_id: offer.order_id })) };
  });

  app.post("/api/riders/:id/offers/:offerId/accept", {
    preHandler: allowRoles("rider"),
    schema: {
      tags: ["riders"],
      security: [{ bearerAuth: [] }],
      params: {
        type: "object",
        required: ["id", "offerId"],
        properties: { id: { type: "string", format: "uuid" }, offerId: { type: "string", format: "uuid" } }
      }
    }
  }, async (request) => {
    const { id, offerId } = z.object({ id: z.string().uuid(), offerId: z.string().uuid() }).parse(request.params);
    if (id !== actorId(request)) throw new HttpError(403, "forbidden", "You can only accept your own offer");
    await acceptOffer(offerId, id);
    return { status: "accepted" };
  });
}
