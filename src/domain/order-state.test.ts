import { describe, expect, it } from "vitest";
import { getTransitionError } from "./order-state.js";

describe("order state transitions", () => {
  it("requires successful payment before acceptance", () => {
    expect(getTransitionError("PLACED", "ACCEPTED", false, false)?.code).toBe("payment_required");
    expect(getTransitionError("PLACED", "ACCEPTED", true, false)).toBeNull();
  });

  it("requires an assigned rider before pickup", () => {
    expect(getTransitionError("READY", "PICKED_UP", true, false)?.code).toBe("rider_required");
    expect(getTransitionError("READY", "PICKED_UP", true, true)).toBeNull();
  });

  it("rejects illegal and terminal-state transitions", () => {
    expect(getTransitionError("PLACED", "READY", true, false)?.code).toBe("invalid_transition");
    expect(getTransitionError("DELIVERED", "CANCELLED", true, true)?.code).toBe("invalid_transition");
  });
});
