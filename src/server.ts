import { config } from "./config.js";
import { buildApp } from "./app.js";
import { migrate, pool } from "./db.js";
import { dispatchQueue, redis } from "./redis.js";

await migrate();
const app = await buildApp();
await app.listen({ port: config.PORT, host: "0.0.0.0" });

async function shutdown() {
  await app.close();
  await dispatchQueue.close();
  await pool.end();
  await redis.quit();
  process.exit(0);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
