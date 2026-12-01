const serviceTypes = ["errand", "package", "taxi"];
import { rideCategories, validCoordinates } from "./rides.js";

function requiredText(value, label) {
  if (typeof value !== "string" || !value.trim() || value.length > 500) {
    throw new Error(`${label} is required and must be under 500 characters`);
  }
  return value.trim();
}

export function quoteService(state, payload) {
  if (!serviceTypes.includes(payload.type)) {
    throw new Error("Choose a valid errand, package or ride service");
  }

  const pickup = requiredText(payload.pickup, "Pickup location");
  const destination = requiredText(payload.destination, "Destination");
  const description =
    payload.description === undefined
      ? payload.type
      : requiredText(payload.description, "Service details");
  const details = {};
  const points = {};
  if (payload.type === "errand") {
    for (const key of ["pickupCoordinates", "destinationCoordinates"]) {
      if (payload[key] !== undefined) {
        if (!validCoordinates(payload[key]))
          throw new Error("Invalid errand location coordinates");
        points[key] = {
          latitude: payload[key].latitude,
          longitude: payload[key].longitude,
        };
      }
    }
  }

  if (payload.type === "errand" && payload.budget !== undefined) {
    if (
      !Number.isFinite(payload.budget) ||
      payload.budget < 0 ||
      payload.budget > 1000000
    ) {
      throw new Error("Item budget must be between ₦0 and ₦1,000,000");
    }
    details.budget = payload.budget;
  }

  if (payload.type === "package") {
    for (const key of ["senderName", "receiverName", "receiverPhone"]) {
      if (payload[key] !== undefined) {
        details[key] = requiredText(payload[key], key.replace(/([A-Z])/g, " $1"));
      }
    }
    if (payload.packageSize !== undefined) {
      if (!["small", "medium", "large"].includes(payload.packageSize)) {
        throw new Error("Choose a valid package size");
      }
      details.packageSize = payload.packageSize;
    }
    details.fragile = payload.fragile === true;
  }

  if (payload.type === "taxi") {
    if (payload.vehicleType !== undefined && !rideCategories[payload.vehicleType]) {
      throw new Error("Choose a valid ride category");
    }
    details.vehicleType = payload.vehicleType || "economy";
  }

  const category =
    payload.type === "taxi"
      ? (state.pricing.taxi || rideCategories)[details.vehicleType]
      : null;
  const deliveryFee = category
    ? category.base + 5 * category.perKm
    : state.pricing.base + 5 * state.pricing.perKm;
  const serviceFee = category ? category.bookingFee : state.pricing.service;
  return {
    type: payload.type,
    ...points,
    pickup,
    destination,
    description,
    serviceDetails: details,
    instructions:
      typeof payload.instructions === "string"
        ? payload.instructions.trim().slice(0, 500)
        : "",
    deliveryFee,
    serviceFee,
    fee: deliveryFee + serviceFee,
    total: deliveryFee + serviceFee,
    distanceKm: 5,
  };
}
