import { AIMessageChunk, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import { config } from "../config.js";
import { pool } from "../db.js";
import { HttpError } from "../errors.js";
import { redis } from "../redis.js";

type SupportOrder = {
  id: string;
  customer_id: string;
  status: string;
  created_at: Date;
  paid_at: Date | null;
  rider_id: string | null;
  status_changed_at: Date;
};

export type SupportSnapshot = {
  order_id: string;
  status: string;
  created_at: string;
  paid_at: string | null;
  stage_started_at: string;
  age_minutes: number;
  stage_minutes: number;
  rider_id: string | null;
  rider_location: { lat: number; lng: number } | null;
};

const supportSnapshotSchema = z.object({
  order_id: z.string().uuid(),
  status: z.string(),
  created_at: z.string(),
  paid_at: z.string().nullable(),
  stage_started_at: z.string(),
  age_minutes: z.number().nonnegative(),
  stage_minutes: z.number().nonnegative(),
  rider_id: z.string().uuid().nullable(),
  rider_location: z.object({ lat: z.number(), lng: z.number() }).nullable()
});

export type DelayDiagnosis = {
  order_id: string;
  status: string;
  delay_reason: string | null;
  is_late: boolean;
  stage_minutes: number;
  threshold_minutes: number;
};

export function createSupportTools(orderId: string, requesterId: string, isAdmin: boolean) {
  let snapshot: SupportSnapshot | undefined;
  let diagnosis: DelayDiagnosis | undefined;

  const getOrderSnapshot = tool(
    async () => {
      const result = await pool.query<SupportOrder>(
        `SELECT orders.id, orders.customer_id, orders.status, orders.created_at, orders.paid_at,
                orders.rider_id, COALESCE(events.created_at, orders.created_at) AS status_changed_at
         FROM orders
         LEFT JOIN LATERAL (
           SELECT created_at FROM order_status_events
           WHERE order_id = orders.id
           ORDER BY created_at DESC, id DESC
           LIMIT 1
         ) events ON true
         WHERE orders.id = $1`,
        [orderId]
      );
      const order = result.rows[0];
      if (!order) throw new HttpError(404, "order_not_found", "Order not found");
      if (!isAdmin && order.customer_id !== requesterId) {
        throw new HttpError(403, "forbidden", "You cannot ask about this order");
      }

      let location: { lat: number; lng: number } | null = null;
      if (order.rider_id && await redis.exists(`rider:online:${order.rider_id}`)) {
        const point = (await redis.geopos("riders:locations", order.rider_id))[0];
        if (point?.[0] && point[1]) location = { lng: Number(point[0]), lat: Number(point[1]) };
      }
      const now = Date.now();
      snapshot = {
        order_id: order.id,
        status: order.status,
        created_at: order.created_at.toISOString(),
        paid_at: order.paid_at?.toISOString() ?? null,
        stage_started_at: order.status_changed_at.toISOString(),
        age_minutes: Math.max(0, Math.floor((now - order.created_at.getTime()) / 60_000)),
        stage_minutes: Math.max(0, Math.floor((now - order.status_changed_at.getTime()) / 60_000)),
        rider_id: order.rider_id,
        rider_location: location
      };
      return JSON.stringify(snapshot);
    },
    {
      name: "get_order_snapshot",
      description: "Fetch the authenticated customer's real order status, elapsed times, and current rider location.",
      schema: z.object({})
    }
  );

  const classifyDelayReason = tool(
    async () => {
      const current = snapshot ?? await getSnapshotForDiagnosis();
      const reasonByStatus: Record<string, string> = {
        PLACED: "awaiting_restaurant_acceptance",
        ACCEPTED: "restaurant_preparation",
        READY: current.rider_id ? "waiting_for_pickup" : "awaiting_rider_assignment",
        PICKED_UP: "delivery_in_progress"
      };
      const reason = current.paid_at === null
        ? "payment_pending"
        : reasonByStatus[current.status] ?? null;
      const isLate = reason !== null && current.stage_minutes >= config.SUPPORT_DELAY_THRESHOLD_MINUTES;
      diagnosis = {
        order_id: current.order_id,
        status: current.status,
        delay_reason: reason,
        is_late: isLate,
        stage_minutes: current.stage_minutes,
        threshold_minutes: config.SUPPORT_DELAY_THRESHOLD_MINUTES
      };
      if (isLate && reason) {
        await pool.query(
          "INSERT INTO support_delay_reasons (order_id, reason) VALUES ($1, $2)",
          [orderId, reason]
        );
      }
      return JSON.stringify(diagnosis);
    },
    {
      name: "classify_delay_reason",
      description: "Use recorded order/payment/status data to classify the current delivery stage and whether it exceeds the configured delay threshold.",
      schema: z.object({})
    }
  );

  async function getSnapshotForDiagnosis(): Promise<SupportSnapshot> {
    const output = await getOrderSnapshot.invoke({});
    return supportSnapshotSchema.parse(JSON.parse(output));
  }

  return {
    tools: [getOrderSnapshot, classifyDelayReason] as const,
    get snapshot() {
      return snapshot;
    },
    get diagnosis() {
      return diagnosis;
    }
  };
}

type SupportTools = ReturnType<typeof createSupportTools>["tools"];

export type SupportModelFactory = (tools: SupportTools) => {
  invoke(messages: BaseMessage[]): Promise<AIMessageChunk>;
};

export function createAzureSupportModel(tools: SupportTools): {
  invoke(messages: BaseMessage[]): Promise<AIMessageChunk>;
} {
  const {
    AZURE_OPENAI_API_KEY: apiKey,
    AZURE_OPENAI_ENDPOINT: endpoint,
    AZURE_OPENAI_CHAT_DEPLOYMENT: deployment
  } = config;
  if (!apiKey || !endpoint || !deployment) {
    throw new HttpError(503, "ai_support_unconfigured", "Azure OpenAI support is not configured");
  }
  const model = new ChatOpenAI({
    model: deployment,
    apiKey,
    configuration: { baseURL: endpoint },
    temperature: 0,
    maxRetries: 1,
    timeout: 15_000
  }).bindTools([...tools]);
  return { invoke: (messages) => model.invoke(messages) };
}

export async function runSupportToolCalls(
  question: string,
  tools: SupportTools,
  modelFactory: SupportModelFactory
): Promise<void> {
  const model = modelFactory(tools);
  const messages: BaseMessage[] = [
    new SystemMessage(
      "You are Tomato delivery support. Call get_order_snapshot for delivery status or location questions. " +
      "Call classify_delay_reason for late or delay questions. Use only those tool results; never infer an order status, " +
      "location, payment state, or delay reason. Do not answer until the relevant tool has run."
    ),
    new HumanMessage(question)
  ];
  const toolsByName = new Map<string, (typeof tools)[number]>();
  for (const supportTool of tools) toolsByName.set(supportTool.name, supportTool);
  let calledTool = false;

  for (let turn = 0; turn < 4; turn++) {
    const response = await model.invoke(messages);
    messages.push(response);
    const calls = response.tool_calls ?? [];
    if (calls.length === 0) break;
    for (const call of calls) {
      const selected = toolsByName.get(call.name);
      if (!selected || !call.id) {
        throw new HttpError(502, "ai_tool_call_invalid", "Azure returned an unsupported support tool call");
      }
      const output = await selected.invoke(call);
      messages.push(new ToolMessage({
        content: typeof output === "string" ? output : JSON.stringify(output),
        tool_call_id: call.id,
        name: call.name
      }));
      calledTool = true;
    }
  }
  if (!calledTool) {
    throw new HttpError(502, "ai_tool_call_missing", "Azure did not request an order-data tool");
  }
}
