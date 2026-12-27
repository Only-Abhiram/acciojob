
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { config } from "./config.js";

export const redis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: null
});

export const dispatchQueue = new Queue("dispatch", {
  connection: redis,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 1_000 },
    removeOnComplete: true,
    removeOnFail: 1_000
  }
});
