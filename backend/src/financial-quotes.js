import { randomUUID } from "node:crypto";
import { quoteFood } from "./food.js";
import { drivingRoute, coordinates } from "./ride-providers.js";
import { kobo, nairaToKobo, financialError } from "./financial-ledger.js";

export class FinancialQuotes {
  constructor(operations, { route = drivingRoute } = {}) {
    this.operations = operations;
    this.pricing = operations.pricing;
    this.route = route;
  }
  async food(user, state, payload) {
    if (user.role !== "customer") throw financialError("Customer access required", 403);
    // Reuse the existing catalogue's single-vendor, availability and item rules.
    // Its old provisional delivery amount is deliberately never consumed here.
    const catalogue = quoteFood(state, payload);
    const vendor = state.vendors.find((item) => item.id === catalogue.vendorId);
    const pickup = coordinates(vendor.location);
    const destination = coordinates(payload.destinationCoordinates);
    const route = await this.route(pickup, destination);
    if (
      !Number.isFinite(route.distanceMetres) ||
      route.distanceMetres <= 0 ||
      !Number.isFinite(route.durationSeconds) ||
      route.durationSeconds < 0
    )
      throw financialError(
        "A verified driving route is required before food checkout",
        409,
      );
    const subtotalKobo = catalogue.items.reduce(
      (sum, item) => kobo(sum + kobo(nairaToKobo(item.unitPrice) * item.quantity)),
      0,
    );
    const snapshot = this.pricing.quote("food", {
      subtotalKobo,
      restaurantCommissionBps:
        vendor.commissionRate === undefined
          ? undefined
          : Math.round(vendor.commissionRate * 10000),
      roadDistanceMetres: Math.ceil(route.distanceMetres),
      distanceSource: "driving",
    });
    const quote = {
      id: randomUUID(),
      ownerId: user.id,
      service: "food",
      createdAt: this.operations.ledger.now(),
      expiresAt: this.operations.ledger.now() + 120000,
      vendorId: catalogue.vendorId,
      items: catalogue.items.map((item) => ({
        productId: item.productId,
        ...(item.variationId ? { variationId: item.variationId } : {}),
        quantity: item.quantity,
        unitPriceKobo: nairaToKobo(item.unitPrice),
      })),
      pickup,
      destination,
      route,
      snapshot,
    };
    this.operations.save("quotes", quote);
    return quote;
  }
  owned(user, id, service) {
    const quote = this.operations.get("quotes", id);
    if (!quote || quote.ownerId !== user.id || quote.service !== service)
      throw financialError("Financial quote not found", 404);
    if (quote.expiresAt <= this.operations.ledger.now())
      throw financialError(
        "Financial quote expired. Review the current price before paying.",
        409,
      );
    return quote;
  }
}

// Rates originate in the existing admin-managed fare configuration. Multiplying
// in BigInt avoids floating-point naira in the new accounting calculation.
export function routeFareKobo(policy, route) {
  const distance = Math.ceil(route.distanceMetres);
  const seconds = Math.ceil(route.durationSeconds);
  if (
    !Number.isSafeInteger(distance) ||
    distance < 0 ||
    !Number.isSafeInteger(seconds) ||
    seconds < 0
  )
    throw financialError("A valid driving-route distance and duration are required");
  const base = nairaToKobo(policy.base);
  const perKm = nairaToKobo(policy.perKm);
  const perMinute = nairaToKobo(policy.perMinute ?? 0);
  const minimum = nairaToKobo(policy.minimumFare ?? 0);
  const numerator =
    BigInt(base) * 60000n +
    BigInt(distance) * BigInt(perKm) * 60n +
    BigInt(seconds) * BigInt(perMinute) * 1000n;
  return kobo(Math.max(minimum, Number((numerator + 30000n) / 60000n)));
}
