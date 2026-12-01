import { randomUUID } from "node:crypto";

export const demoPickup = { latitude: 6.4474, longitude: 3.4723, demo: true };
export const rideCategories = {
  economy: { name: "Economy", seats: 4, base: 900, perKm: 340, bookingFee: 200 },
  comfort: { name: "Comfort", seats: 4, base: 1100, perKm: 500, bookingFee: 200 },
  xl: { name: "XL", seats: 6, base: 1400, perKm: 680, bookingFee: 200 },
};

export function validCoordinates(location) {
  return (
    location &&
    Number.isFinite(location.latitude) &&
    Number.isFinite(location.longitude) &&
    Math.abs(location.latitude) <= 90 &&
    Math.abs(location.longitude) <= 180
  );
}

function distanceKm(first, second) {
  const radians = (value) => (value * Math.PI) / 180;
  const latitudeDifference = radians(second.latitude - first.latitude);
  const longitudeDifference = radians(second.longitude - first.longitude);
  const arc =
    Math.sin(latitudeDifference / 2) ** 2 +
    Math.cos(radians(first.latitude)) *
      Math.cos(radians(second.latitude)) *
      Math.sin(longitudeDifference / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(arc), Math.sqrt(1 - arc));
}

export function nearbyDrivers(
  state,
  category = "economy",
  pickup = demoPickup,
  excluded = [],
  now = Date.now(),
) {
  if (!validCoordinates(pickup)) throw new Error("Invalid pickup coordinates");
  return state.drivers
    .filter((driver) => {
      const categories = driver.rideCategories || ["economy"];
      return (
        driver.approved &&
        driver.online &&
        ["taxi", "both"].includes(driver.role) &&
        categories.includes(category) &&
        !excluded.includes(driver.id) &&
        validCoordinates(driver.location) &&
        driver.location.demo !== true &&
        now >= driver.location.updatedAt &&
        now - driver.location.updatedAt <= 120000 &&
        !state.orders.some(
          (order) =>
            order.driverId === driver.id &&
            !["completed", "cancelled"].includes(order.status),
        )
      );
    })
    .map((driver) => ({
      ...driver,
      pickupDistanceKm: distanceKm(pickup, driver.location),
      pickupEta: driver.location.demo
        ? driver.eta
        : Math.max(1, Math.ceil(distanceKm(pickup, driver.location) / 0.25)),
    }))
    .filter((driver) => driver.pickupDistanceKm <= 12)
    .sort((first, second) => first.pickupDistanceKm - second.pickupDistanceKm);
}

export function rideOptions(state, payload) {
  if (typeof payload.destination !== "string" || !payload.destination.trim())
    throw new Error("Enter your destination");
  if (typeof payload.pickup !== "string" || !payload.pickup.trim())
    throw new Error("Enter your pickup location");
  const pickup = payload.pickupCoordinates;
  if (!validCoordinates(pickup)) throw new Error("Invalid pickup coordinates");
  return {
    demoLocation: !payload.pickupCoordinates || pickup.demo === true,
    routeDistanceKm: 5,
    categories: Object.entries(state.pricing.taxi || rideCategories).map(
      ([id, category]) => {
        const drivers = nearbyDrivers(state, id, pickup);
        return {
          id,
          name: category.name,
          seats: category.seats,
          total: category.base + 5 * category.perKm + category.bookingFee,
          nearbyCount: drivers.length,
          pickupEta: drivers[0]?.pickupEta || null,
        };
      },
    ),
  };
}

export function notify(state, recipient, order, title, message) {
  state.notifications ||= [];
  state.notifications.unshift({
    id: randomUUID(),
    ...recipient,
    orderId: order.id,
    title,
    message,
    createdAt: new Date().toISOString(),
  });
  // Bound the preview event store; production delivery will use durable notification records.
  if (state.notifications.length > 500) state.notifications.length = 500;
}

export function offerRide(state, order, now = Date.now()) {
  const previousStatus = order.status;
  const drivers = nearbyDrivers(
    state,
    order.serviceDetails.vehicleType,
    order.pickupCoordinates || demoPickup,
    order.declinedDriverIds || [],
    now,
  );
  const driver = drivers[0];
  order.driverId = driver?.id || null;
  order.status = driver ? "assigned" : "searching";
  order.offerExpiresAt = driver ? now + 60000 : null;
  order.searchRadiusKm = driver
    ? [3, 5, 8, 12].find((radius) => radius >= driver.pickupDistanceKm)
    : 12;
  if (driver || previousStatus !== order.status)
    order.events.push({ status: order.status, at: new Date(now).toISOString() });
  if (driver) {
    notify(
      state,
      { driverId: driver.id },
      order,
      "New ride request",
      `${order.pickup} → ${order.destination}. Accept or decline this offer.`,
    );
    notify(
      state,
      { customerId: order.customerId },
      order,
      "Waiting for a driver",
      "A nearby driver has received your ride request.",
    );
  }
  return driver;
}

export function reconcileRides(state, now = Date.now()) {
  let changed = false;
  for (const order of state.orders.filter(
    (order) => order.type === "taxi" && ["assigned", "searching"].includes(order.status),
  )) {
    if (order.status === "assigned") {
      const driver = state.drivers.find((candidate) => candidate.id === order.driverId);
      if (
        !order.offerExpiresAt ||
        (order.offerExpiresAt > now && driver?.online && driver.approved)
      )
        continue;
      order.declinedDriverIds ||= [];
      order.declinedDriverIds.push(order.driverId);
      order.driverId = null;
      order.status = "searching";
      changed = true;
    }
    if (order.status === "searching" && offerRide(state, order, now)) changed = true;
  }
  return changed;
}
