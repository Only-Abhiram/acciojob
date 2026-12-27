import Fastify from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import rawBody from "fastify-raw-body";
import { ZodError } from "zod";
import { config } from "./config.js";
import { HttpError } from "./errors.js";
import { registerOrderRoutes } from "./routes/orders.js";
import { registerRiderRoutes } from "./routes/riders.js";
import { registerPaymentRoutes } from "./routes/payments.js";
import { registerSupportRoutes } from "./routes/support.js";
import { registerEvalRoutes } from "./routes/eval.js";
import type { SupportModelFactory } from "./services/support-agent.js";

export async function buildApp(options: { supportModelFactory?: SupportModelFactory } = {}) {
  const app = Fastify({ logger: true });
  await app.register(swagger, {
    openapi: {
      info: { title: "Tomato Dispatch API", version: "1.0.0" },
      servers: [{ url: "http://localhost:3000" }],
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" }
        }
      }
    }
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });
  await app.register(import("@fastify/jwt"), {
    secret: config.JWT_SECRET
  });
  await app.register(rawBody, {
    field: "rawBody",
    global: false,
    encoding: false,
    runFirst: true
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message }
      });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: { code: "validation_error", message: "Request validation failed", details: error.issues }
      });
    }
    if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" && error.statusCode < 500) {
      return reply.code(error.statusCode).send({
        error: { code: "validation_error", message: error.message }
      });
    }
    app.log.error(error);
    return reply.code(500).send({
      error: { code: "internal_error", message: "An unexpected error occurred" }
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({
      error: { code: "not_found", message: "Route not found" }
    });
  });

  app.get("/health", async () => ({ status: "ok" }));
  await registerOrderRoutes(app);
  await registerRiderRoutes(app);
  await registerPaymentRoutes(app);
  await registerSupportRoutes(app, options.supportModelFactory);
  await registerEvalRoutes(app);
  return app;
}
