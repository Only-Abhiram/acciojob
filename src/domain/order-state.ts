export type MutableOrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "READY"
  | "PICKED_UP"
  | "DELIVERED"
  | "CANCELLED";

const transitions: Record<MutableOrderStatus, readonly MutableOrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: []
};

export function getTransitionError(
  current: MutableOrderStatus,
  next: MutableOrderStatus,
  paid: boolean,
  hasRider: boolean
): { code: string; message: string } | null {
  if (!transitions[current].includes(next)) {
    return { code: "invalid_transition", message: `Cannot change order from ${current} to ${next}` };
  }
  if (next === "ACCEPTED" && !paid) {
    return { code: "payment_required", message: "Order cannot be accepted before payment succeeds" };
  }
  if (next === "PICKED_UP" && !hasRider) {
    return { code: "rider_required", message: "A rider must accept the offer before pickup" };
  }
  return null;
}
