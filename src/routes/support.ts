import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorId, allowRoles } from "../auth.js";
import { HttpError } from "../errors.js";
import {
  createAzureSupportModel,
  createSupportTools,
  runSupportToolCalls,
  type SupportModelFactory
} from "../services/support-agent.js";

export async function registerSupportRoutes(
  app: FastifyInstance,
  modelFactory: SupportModelFactory = createAzureSupportModel
): Promise<void> {
  app.post("/api/support/ask", {
    preHandler: allowRoles("customer", "admin"),
    schema: {
      tags: ["support"],
      security: [{ bearerAuth: [] }],
      body: {
        type: "object",
        required: ["order_id", "question"],
        properties: {
          order_id: { type: "string", format: "uuid" },
          question: { type: "string", minLength: 1 }
        }
      }
    }
  }, async (request) => {
    const body = z.object({
      order_id: z.string().uuid(),
      question: z.string().min(1).max(1000)
    }).parse(request.body);
    const tools = createSupportTools(
      body.order_id,
      actorId(request),
      request.user.role === "admin"
    );
    await runSupportToolCalls(body.question, tools.tools, modelFactory);

    if (!tools.snapshot) await tools.tools[0].invoke({});
    const snapshot = tools.snapshot;
    if (!snapshot) throw new HttpError(502, "order_data_missing", "Order lookup did not return data");

    const asksAboutDelay = /\b(late|delay|behind schedule|taking so long)\b/i.test(body.question);
    if (asksAboutDelay && !tools.diagnosis) await tools.tools[1].invoke({});
    const diagnosis = asksAboutDelay ? tools.diagnosis : undefined;
    const answer = asksAboutDelay
      ? diagnosis?.is_late
        ? `Order ${snapshot.order_id} is ${snapshot.status}. The recorded delay classification is ${diagnosis.delay_reason}; it has been in this stage for ${diagnosis.stage_minutes} minutes, above the ${diagnosis.threshold_minutes}-minute threshold.`
        : `Order ${snapshot.order_id} is ${snapshot.status}. The recorded stage is ${diagnosis?.delay_reason ?? "complete or not classified"}; no active-stage delay has crossed the ${diagnosis?.threshold_minutes ?? "configured"}-minute threshold.`
      : `Order ${snapshot.order_id} is ${snapshot.status}.${snapshot.rider_location
        ? ` Latest rider location: ${snapshot.rider_location.lat}, ${snapshot.rider_location.lng}.`
        : " No live rider location is currently available."}`;

    return {
      answer,
      order_id: snapshot.order_id,
      status: snapshot.status,
      rider_location: snapshot.rider_location,
      age_minutes: snapshot.age_minutes,
      stage_minutes: asksAboutDelay ? diagnosis?.stage_minutes : snapshot.stage_minutes,
      delay_reason: diagnosis?.delay_reason ?? null,
      is_late: diagnosis?.is_late ?? false
    };
  });
}
