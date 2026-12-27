import type { Role } from "./auth.js";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { role: Role; sub: string };
    user: { sub: string; role: Role };
  }
}

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}
