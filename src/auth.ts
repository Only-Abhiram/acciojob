import type { FastifyRequest } from "fastify";
import { HttpError } from "./errors.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";

export function allowRoles(...roles: Role[]) {
  return async (request: FastifyRequest): Promise<void> => {
    try {
      await request.jwtVerify();
    } catch {
      throw new HttpError(401, "unauthorized", "A valid bearer token is required");
    }
    const role = request.user.role;
    if (!roles.includes(role)) {
      throw new HttpError(403, "forbidden", "You do not have permission to perform this action");
    }
  };
}

export function actorId(request: FastifyRequest): string {
  return request.user.sub;
}
