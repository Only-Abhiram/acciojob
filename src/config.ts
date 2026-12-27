import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url().default("postgres://tomato:tomato@localhost:5432/tomato"),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(32).default("local-development-secret-change-me"),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default("whsec_aiopen_r2_test"),
  ENABLE_EVAL_ACTORS: z.enum(["true", "false"]).default("false"),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  AZURE_OPENAI_API_KEY: z.string().min(1).optional(),
  AZURE_OPENAI_ENDPOINT: z.string().url().optional(),
  AZURE_OPENAI_CHAT_DEPLOYMENT: z.string().min(1).optional(),
  SUPPORT_DELAY_THRESHOLD_MINUTES: z.coerce.number().positive().default(30)
});

export const config = envSchema.parse(process.env);

if (process.env.NODE_ENV === "production" && config.JWT_SECRET === "local-development-secret-change-me") {
  throw new Error("JWT_SECRET must be set to a unique value in production");
}
