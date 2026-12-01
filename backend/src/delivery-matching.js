import { coordinates, DriverGeoIndex, drivingRoute } from "./ride-providers.js";
import { packageClosed } from "./package-rules.js";
import { zoneAt } from "./service-zones.js";

export async function deliveryRecommendations(
  state,
  financialState,
  order,
  pickup,
  route = drivingRoute,
) {
  const point = coordinates(pickup);
  const candidates = new DriverGeoIndex(state.drivers)
    .near(point)
    .filter(
      (driver) =>
        ["delivery", "both"].includes(driver.role) &&
        driver.deliveryProfile?.enabled !== false &&
        (!driver.deliveryProfile?.zoneIds?.length ||
          driver.deliveryProfile.zoneIds.includes(
            zoneAt(financialState.packageSettings?.zones || [], point)?.id,
          )) &&
        (!driver.userId || driver.userId !== order.customerId) &&
        !state.orders.some(
          (job) =>
            job.id !== order.id &&
            job.driverId === driver.id &&
            !["completed", "cancelled"].includes(job.status),
        ) &&
        !financialState.rides.some(
          (trip) =>
            trip.driverId === driver.id &&
            !["TRIP_COMPLETED", "CANCELLED"].includes(trip.status),
        ) &&
        !financialState.packages.some(
          (delivery) => delivery.riderId === driver.id && !packageClosed(delivery),
        ),
    );
  const results = await Promise.allSettled(
    candidates.slice(0, 8).map(async (driver) => ({
      id: driver.id,
      name: driver.name,
      vehicle: driver.vehicle,
      category: driver.fleetProfile?.category || "INDEPENDENT_PARTNER",
      companyPriority: driver.fleetProfile?.prioritizeDelivery === true,
      route: await route(driver.location, point, { allowZeroDistance: true }),
    })),
  );
  return results
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value)
    .sort(
      (a, b) =>
        (a.companyPriority || b.companyPriority
          ? Number(b.category === "COMPANY_FLEET") -
            Number(a.category === "COMPANY_FLEET")
          : 0) || a.route.durationSeconds - b.route.durationSeconds,
    );
}
