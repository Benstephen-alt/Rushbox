import { financialEnvironment } from "./finance.js";
import { compensationSnapshot, partnerEarning } from "./partner-finance.js";
import { randomUUID, randomInt } from "node:crypto";
import { quoteFood } from "./food.js";
import { quoteService } from "./services.js";
import {
  demoPickup,
  rideCategories,
  offerRide,
  notify,
  validCoordinates,
} from "./rides.js";
export function initialState() {
  return {
    orders: [],
    ledger: [],
    audit: [],
    pricing: {
      base: 800,
      perKm: 180,
      service: 200,
      commission: 0.15,
      taxi: structuredClone(rideCategories),
    },
    notifications: [],
    drivers: [
      {
        id: "d1",
        name: "Tunde Ajayi",
        role: "both",
        vehicle: "Toyota Corolla · KJA 482 FX",
        rating: 4.9,
        eta: 4,
        approved: true,
        online: true,
        rideCategories: ["economy"],
        location: {
          latitude: 6.448,
          longitude: 3.474,
          updatedAt: Date.now(),
          demo: true,
        },
      },
      {
        id: "d2",
        name: "Amaka Okafor",
        role: "delivery",
        vehicle: "Motorcycle · LSR 219 QW",
        rating: 4.8,
        eta: 6,
        approved: true,
        online: true,
      },
      {
        id: "d3",
        name: "Chidi Eze",
        role: "taxi",
        vehicle: "Honda Accord · MUS 736 AB",
        rating: 4.7,
        eta: 8,
        approved: false,
        online: false,
        rideCategories: ["economy", "comfort"],
        location: {
          latitude: 6.449,
          longitude: 3.478,
          updatedAt: Date.now(),
          demo: true,
        },
      },
    ],
    vendors: [
      {
        id: "v1",
        name: "The Good Bowl",
        category: "Fresh & healthy",
        eta: 25,
        icon: "🥗",
        items: [
          { id: "p1", name: "Chicken power bowl", price: 4200 },
          { id: "p2", name: "Garden salad", price: 2800 },
        ],
      },
      {
        id: "v2",
        name: "Mama’s Kitchen",
        category: "Nigerian favourites",
        eta: 30,
        icon: "🍲",
        items: [
          { id: "p3", name: "Jollof rice & chicken", price: 3500 },
          { id: "p4", name: "Plantain side", price: 1200 },
        ],
      },
      {
        id: "v3",
        name: "Crust & Co.",
        category: "Pizza & comfort food",
        eta: 35,
        icon: "🍕",
        items: [{ id: "p5", name: "Margherita pizza", price: 6500 }],
      },
    ],
  };
}
export function candidates(state, type) {
  return state.drivers
    .filter(
      (driver) =>
        driver.approved &&
        driver.online &&
        !driver.suspended &&
        (!driver.userId ||
          (driver.location &&
            !driver.location.demo &&
            Date.now() - driver.location.updatedAt <= 120000)) &&
        (driver.role === "both" ||
          driver.role === (type === "taxi" ? "taxi" : "delivery")) &&
        !state.orders.some(
          (order) =>
            order.driverId === driver.id &&
            !["completed", "cancelled"].includes(order.status),
        ),
    )
    .sort((firstDriver, secondDriver) => firstDriver.eta - secondDriver.eta);
}
function audit(state, action, id) {
  state.audit.unshift({
    id: randomUUID(),
    action,
    reference: id,
    at: new Date().toISOString(),
  });
}
export function command(state, action, payload = {}, financialContext = {}) {
  if (action === "create") {
    if (
      ["food", "errand"].includes(payload.type) &&
      payload.requestId !== undefined &&
      (typeof payload.requestId !== "string" ||
        !/^[A-Za-z0-9_-]{1,100}$/.test(payload.requestId))
    ) {
      throw new Error("Use a valid order request ID");
    }
    if (payload.requestId) {
      const previousOrder = state.orders.find(
        (order) =>
          order.requestId === payload.requestId &&
          order.customerId === (payload.customerId || null),
      );
      if (previousOrder) {
        if (payload.type === "errand") {
          const point = (value) =>
            value ? JSON.stringify([value.latitude, value.longitude]) : null;
          if (
            previousOrder.type !== "errand" ||
            previousOrder.pickup !== payload.pickup?.trim() ||
            previousOrder.destination !== payload.destination?.trim() ||
            previousOrder.description !== (payload.description?.trim() || "errand") ||
            previousOrder.instructions !==
              (payload.instructions?.trim() || "").slice(0, 500) ||
            (previousOrder.serviceDetails?.budget ?? 0) !== (payload.budget ?? 0) ||
            point(previousOrder.pickupCoordinates) !== point(payload.pickupCoordinates) ||
            point(previousOrder.destinationCoordinates) !==
              point(payload.destinationCoordinates)
          ) {
            const error = new Error(
              "This request ID already belongs to another order. Check your activity.",
            );
            error.status = 409;
            throw error;
          }
        }
        if (payload.type === "food") {
          const canonicalItems = (items) =>
            JSON.stringify(
              (items || [])
                .map(({ productId, quantity }) => ({ productId, quantity }))
                .sort((a, b) => a.productId.localeCompare(b.productId)),
            );
          if (
            JSON.stringify(previousOrder.destinationCoordinates ?? null) !==
              JSON.stringify(
                payload.destinationCoordinates
                  ? {
                      latitude: payload.destinationCoordinates.latitude,
                      longitude: payload.destinationCoordinates.longitude,
                    }
                  : null,
              ) ||
            previousOrder.type !== "food" ||
            canonicalItems(previousOrder.items) !==
              canonicalItems(
                payload.items ?? [{ productId: payload.productId, quantity: 1 }],
              ) ||
            previousOrder.destination !== payload.destination?.trim() ||
            previousOrder.instructions !==
              (payload.instructions?.trim() || "").slice(0, 500)
          ) {
            const error = new Error(
              "This request ID already belongs to another order. Check your activity.",
            );
            error.status = 409;
            throw error;
          }
        }
        return previousOrder;
      }
    }
    if (!["food", "errand", "package", "taxi"].includes(payload.type)) {
      throw Error("Choose a valid service");
    }
    if (
      payload.type === "taxi" &&
      payload.customerId &&
      state.orders.some(
        (order) =>
          order.type === "taxi" &&
          order.customerId === payload.customerId &&
          !["completed", "cancelled"].includes(order.status),
      )
    ) {
      throw new Error("You already have an active ride request");
    }
    if (
      typeof payload.destination !== "string" ||
      !payload.destination.trim() ||
      (payload.type !== "food" &&
        (typeof payload.pickup !== "string" || !payload.pickup.trim()))
    ) {
      throw Error("Pickup and destination are required");
    }
    let subtotal = 0;
    let description = payload.description?.trim() || payload.type;
    let foodQuote;
    let serviceQuote;
    if (payload.type === "food") {
      if (financialContext.quote) quoteFood(state, payload);
      foodQuote = financialContext.quote?.display || quoteFood(state, payload);
      if (payload.destination.trim().length > 250)
        throw new Error("Delivery addresses must be at most 250 characters");
      if (
        payload.expectedTotal !== undefined &&
        (!Number.isFinite(payload.expectedTotal) ||
          payload.expectedTotal < 0 ||
          payload.expectedTotal !== foodQuote.total)
      ) {
        const error = new Error(
          "Prices changed. Review the updated total before placing your order.",
        );
        error.status = 409;
        error.code = "FOOD_PRICE_CHANGED";
        throw error;
      }
      if (
        payload.destinationCoordinates !== undefined &&
        !validCoordinates(payload.destinationCoordinates)
      )
        throw new Error("Invalid delivery coordinates");
      subtotal = foodQuote.subtotal;
      description = foodQuote.items
        .map((item) => `${item.quantity} × ${item.name}`)
        .join(", ");
    }
    const fee = state.pricing.base + 5 * state.pricing.perKm + state.pricing.service;
    const order = {
      id: randomUUID(),
      number: "RB-" + String(state.orders.length + 1001),
      type: payload.type,
      pickup: foodQuote?.pickup ?? payload.pickup.trim(),
      destination: payload.destination.trim(),
      description,
      total: subtotal + fee,
      fee,
      status: "placed",
      paymentEnvironment: financialEnvironment(),
      driverId: null,
      pin: String(randomInt(1000, 10000)),
      createdAt: new Date().toISOString(),
      events: [{ status: "placed", at: new Date().toISOString() }],
      requestId: payload.requestId || null,
      customerId: payload.customerId || null,
      instructions:
        typeof payload.instructions === "string"
          ? payload.instructions.trim().slice(0, 500)
          : "",
    };
    if (foodQuote) {
      Object.assign(order, foodQuote);
      if (payload.destinationCoordinates)
        order.destinationCoordinates = {
          latitude: payload.destinationCoordinates.latitude,
          longitude: payload.destinationCoordinates.longitude,
        };
    } else {
      serviceQuote = financialContext.quote?.display || quoteService(state, payload);
      if (
        payload.type === "errand" &&
        payload.expectedTotal !== undefined &&
        (!Number.isFinite(payload.expectedTotal) ||
          payload.expectedTotal !== serviceQuote.total)
      ) {
        const error = new Error(
          "Service fees changed. Preview the updated fee before requesting your errand.",
        );
        error.status = 409;
        error.code = "ERRAND_PRICE_CHANGED";
        throw error;
      }
      Object.assign(order, serviceQuote);
    }
    if (payload.type === "taxi") {
      order.pickupCoordinates = payload.pickupCoordinates;
      if (!validCoordinates(order.pickupCoordinates))
        throw new Error("Invalid pickup coordinates");
      offerRide(state, order);
    }
    state.orders.unshift(order);
    audit(state, "Booking created", order.number);
    return order;
  }
  if (action === "driver-location") {
    const driver = state.drivers.find((candidate) => candidate.id === payload.id);
    if (!driver?.approved || driver.suspended || !driver.online)
      throw new Error("Go online with an approved account before sharing location");
    if (payload.stop) {
      driver.location = null;
      return { updated: true };
    }
    if (!validCoordinates(payload)) throw new Error("Invalid driver coordinates");
    if (
      payload.accuracy !== undefined &&
      (!Number.isFinite(payload.accuracy) ||
        payload.accuracy < 0 ||
        payload.accuracy > 200)
    )
      throw new Error("GPS accuracy must be within 200 metres");
    driver.location = {
      latitude: payload.latitude,
      longitude: payload.longitude,
      updatedAt: Date.now(),
      accuracy: payload.accuracy ?? null,
      heading: Number.isFinite(payload.heading)
        ? ((payload.heading % 360) + 360) % 360
        : null,
      speed: Number.isFinite(payload.speed) && payload.speed >= 0 ? payload.speed : null,
      demo: payload.demo === true,
    };
    if (process.env.RETAIN_DRIVER_LOCATION_HISTORY === "true") {
      driver.locationHistory = [...(driver.locationHistory || []), { ...driver.location }]
        .filter((point) => Date.now() - point.updatedAt < 3600000)
        .slice(-720);
    } else driver.locationHistory = [];
    return { updated: true };
  }
  if (action === "online" || action === "approve") {
    const driver = state.drivers.find((driver) => driver.id === payload.id);
    if (!driver) {
      throw Error("Partner not found");
    }
    if (action === "approve") {
      driver.approved = true;
    } else {
      if (!driver.approved || driver.suspended) {
        throw Error("Verification required before going online");
      }
      driver.online = Boolean(payload.online);
      if (!driver.online) driver.location = null;
    }
    audit(state, action, driver.id);
    return driver;
  }
  if (action === "pricing") {
    for (const key of ["base", "perKm", "service"]) {
      if (!Number.isFinite(payload[key]) || payload[key] < 0 || payload[key] > 100000) {
        throw Error("Invalid pricing");
      }
    }
    Object.assign(state.pricing, {
      base: payload.base,
      perKm: payload.perKm,
      service: payload.service,
    });
    audit(state, "Pricing updated", "pricing");
    return state.pricing;
  }
  const order = state.orders.find((order) => order.id === payload.id);
  if (!order) {
    throw Error("Booking not found");
  }
  if (action === "cancel-ride") {
    if (
      order.type !== "taxi" ||
      !["searching", "assigned", "accepted", "at_pickup"].includes(order.status)
    ) {
      throw new Error("This ride can no longer be cancelled");
    }
    if (order.driverId)
      notify(
        state,
        { driverId: order.driverId },
        order,
        "Ride cancelled",
        "The customer cancelled this ride request.",
      );
    order.status = "cancelled";
    order.offerExpiresAt = null;
    order.events.push({ status: "cancelled", at: new Date().toISOString() });
    audit(state, "Ride cancelled", order.number);
    return order;
  }
  if (action === "assign" || action === "reassign-delivery") {
    if (order.type === "taxi")
      throw new Error("Rides are offered directly to nearby drivers");
    const allowedStates =
      action === "reassign-delivery"
        ? ["assigned", "accepted", "at_pickup"]
        : ["placed", "searching"];
    if (!allowedStates.includes(order.status)) {
      throw Error("Booking already assigned");
    }
    if (!candidates(state, order.type).some((driver) => driver.id === payload.driverId)) {
      throw Error("Partner is unavailable");
    }
    if (action === "reassign-delivery")
      order.events.push({
        status: order.status,
        action: "ADMIN_REASSIGNED",
        previousDriverId: order.driverId,
        at: new Date().toISOString(),
      });
    order.driverId = payload.driverId;
    order.compensationPolicy = compensationSnapshot(
      state.drivers.find((driver) => driver.id === payload.driverId),
      state.pricing.commission,
    );
    order.status = "assigned";
  } else if (action === "reject") {
    if (order.type !== "taxi" || order.status !== "assigned")
      throw new Error("Only pending ride offers can be declined");
    order.declinedDriverIds ||= [];
    order.declinedDriverIds.push(order.driverId);
    order.driverId = null;
    offerRide(state, order);
    notify(
      state,
      { customerId: order.customerId },
      order,
      "Finding another driver",
      "Your ride request is being offered to another eligible driver.",
    );
  } else if (action === "advance") {
    if (order.type === "taxi" && order.status === "assigned") {
      const driver = state.drivers.find((candidate) => candidate.id === order.driverId);
      if (
        (order.offerExpiresAt && order.offerExpiresAt <= Date.now()) ||
        !driver?.approved ||
        !driver.online
      ) {
        throw new Error("This ride offer is no longer available");
      }
    }
    const flow = ["assigned", "accepted", "at_pickup", "in_progress", "completed"];
    const next = flow[flow.indexOf(order.status) + 1];
    if (!flow.includes(order.status) || !next) {
      throw Error("No next step");
    }
    if (
      ((order.type === "taxi" && next === "in_progress") ||
        (order.type !== "taxi" && next === "completed")) &&
      payload.pin !== order.pin
    ) {
      throw Error("The confirmation PIN is incorrect");
    }
    order.status = next;
    if (order.type === "taxi") {
      notify(
        state,
        { customerId: order.customerId },
        order,
        next === "accepted" ? "Your driver accepted" : "Ride updated",
        next === "accepted"
          ? "Your driver is on the way to your pickup."
          : `Your ride is now ${next.replaceAll("_", " ")}.`,
      );
    }
    if (next === "completed" && !order.financeSnapshot) {
      state.ledger.push({
        id: randomUUID(),
        reference: order.id,
        kind: "driver_earning",
        environment: order.paymentEnvironment || "legacy",
        amount: partnerEarning(
          order.compensationPolicy,
          order.fee,
          state.pricing.commission,
        ),
        driverId: order.driverId,
        at: new Date().toISOString(),
      });
    }
  } else {
    throw Error("Unknown action");
  }
  order.events.push({ status: order.status, at: new Date().toISOString() });
  audit(state, action + " → " + order.status, order.number);
  return order;
}
