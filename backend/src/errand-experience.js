import { randomUUID } from "node:crypto";
import { coordinates, drivingRoute } from "./ride-providers.js";
const accepted = new Set(["accepted", "at_pickup", "in_progress"]);
export function errandForUser(state, user, id) {
  const order = state.orders.find((item) => item.id === id && item.type === "errand");
  if (
    !order ||
    !(
      user.role === "admin" ||
      order.customerId === user.id ||
      (user.role === "partner" && order.driverId === user.driverId)
    )
  )
    throw new Error("Errand not available to this account");
  return order;
}
export function changeCustomerErrand(state, user, action, payload, now = Date.now()) {
  const order = errandForUser(state, user, payload.id);
  if (user.role !== "customer" || order.customerId !== user.id)
    throw new Error("Customer ownership required");
  if (action === "cancel") {
    if (order.status === "cancelled") return order;
    if (!["placed", "searching", "assigned", "accepted"].includes(order.status))
      throw new Error(
        "Cancel only before the rider starts the task. Contact support afterwards.",
      );
    order.status = "cancelled";
    order.events.push({ status: "cancelled", at: new Date(now).toISOString() });
  } else if (action === "feedback") {
    if (order.status !== "completed" || order.feedback)
      throw new Error("Feedback is available once after completion");
    if (
      !Number.isInteger(payload.rating) ||
      payload.rating < 1 ||
      payload.rating > 5 ||
      (payload.comment !== undefined &&
        (typeof payload.comment !== "string" || payload.comment.length > 1000))
    )
      throw new Error("Choose 1–5 stars and a comment under 1000 characters");
    order.feedback = {
      rating: payload.rating,
      comment: (payload.comment || "").trim(),
      createdAt: new Date(now).toISOString(),
    };
  } else throw new Error("Unsupported errand action");
  state.audit.unshift({
    id: randomUUID(),
    action: `Errand ${action}`,
    reference: order.id,
    actor: user.id,
    at: new Date(now).toISOString(),
  });
  return order;
}
export async function errandRoute(state, user, payload, route = drivingRoute) {
  if (user.role !== "customer") throw new Error("Customer route preview required");
  return route(coordinates(payload.pickup), coordinates(payload.destination));
}
export async function errandTracking(
  getState,
  user,
  payload,
  route = drivingRoute,
  now = Date.now(),
) {
  const order = errandForUser(getState(), user, payload.id);
  if (!accepted.has(order.status))
    throw new Error("Tracking requires an accepted errand");
  const driverId = order.driverId;
  const status = order.status;
  const driver = getState().drivers.find((item) => item.id === driverId);
  const location = driver?.location;
  if (
    !driver?.online ||
    !location ||
    location.demo ||
    now - location.updatedAt > 30000 ||
    location.updatedAt > now + 10000
  )
    return { route: null, locationUpdatedAt: location?.updatedAt ?? null };
  const target =
    status === "in_progress" ? order.destinationCoordinates : order.pickupCoordinates;
  const result = await route(coordinates(location), coordinates(target), {
    allowZeroDistance: true,
  });
  const current = errandForUser(getState(), user, payload.id);
  if (current.status !== status || current.driverId !== driverId)
    throw new Error("Errand changed; refresh its tracking");
  return { route: result, locationUpdatedAt: location.updatedAt, driverId, status };
}
