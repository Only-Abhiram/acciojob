import { Worker } from "bullmq";
import { migrate, pool } from "./db.js";
import { config } from "./config.js";
import { dispatchQueue, redis } from "./redis.js";
import { dispatchOrder, expireDueOffers, expireOffer, publishPendingDispatches } from "./services/dispatch.js";

await migrate();

await dispatchQueue.upsertJobScheduler(
  "sweep-expired-offers",
  { every: 5_000 },
  { name: "sweep-expired-offers", data: {} }
);
await dispatchQueue.upsertJobScheduler(
  "publish-dispatch-outbox",
  { every: 1_000 },
  { name: "publish-dispatch-outbox", data: {} }
);
const worker = new Worker(
  "dispatch",
  async (job) => {
    if (job.name === "offer-timeout") {
      await expireOffer(String(job.data.offerId));
      return;
    }
    if (job.name === "sweep-expired-offers") {
      await expireDueOffers();
      return;
    }
    if (job.name === "publish-dispatch-outbox") {
      await publishPendingDispatches();
      return;
    }
    await dispatchOrder(String(job.data.orderId));
  },
  { connection: redis, concurrency: 20 }
);

worker.on("failed", (job, error) => {
  console.error(`Dispatch job ${job?.id ?? "unknown"} failed`, error);
});
worker.on("error", (error) => {
  console.error("Dispatch worker error", error);
});

console.info(`Dispatch worker running (radius ${config.DISPATCH_RADIUS_KM} km)`);

async function shutdown() {
  await worker.close();
  await pool.end();
  await redis.quit();
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
