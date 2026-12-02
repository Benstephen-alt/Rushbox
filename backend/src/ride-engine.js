import { compensationSnapshot, partnerEarning } from "./partner-finance.js";
import { pointInServiceArea, zoneAt } from "./service-zones.js";
import { postOperationalAccruals } from "./operational-accounting.js";
import {
  walletBalance,
  financialEnvironment,
  inFinancialEnvironment,
  postLedger as entry,
} from "./finance.js";
import { packageClosed } from "./package-rules.js";
import { randomUUID, randomInt } from "node:crypto";
import { rideCategories } from "./rides.js";
import {
  coordinates,
  distanceMetres,
  DriverGeoIndex,
  drivingRoute,
} from "./ride-providers.js";

export const finished = (ride) => ["TRIP_COMPLETED", "CANCELLED"].includes(ride.status);
export const accepted = (ride) =>
  !["REQUESTED", "SEARCHING_DRIVER", "CANCELLED"].includes(ride.status);
const stamp = () => new Date().toISOString();
const text = (value, label) => {
  if (typeof value !== "string" || !value.trim() || value.length > 500)
    throw new Error(`${label} is required (maximum 500 characters)`);
  return value.trim();
};

export { walletBalance } from "./finance.js";

function transition(ride, status, actor, details = {}) {
  ride.status = status;
  const at = stamp();
  ride.updatedAt = at;
  ride.timestamps[status] = at;
  ride.events.push({ status, at, actor: actor.id, ...details });
}

export function canCommunicate(ride, user) {
  return (
    accepted(ride) &&
    !finished(ride) &&
    (ride.customerId === user.id ||
      (user.role === "partner" && ride.driverId === user.driverId))
  );
}

export class RideEngine {
  constructor(store, getDeliveryState, route = drivingRoute) {
    this.store = store;
    this.deliveryState = getDeliveryState;
    this.route = route;
    this.quotes = new Map();
    this.commit = (operation) => this.store.transaction(operation);
  }

  migrateLegacy(orders) {
    if (
      this.store.database
        .prepare("SELECT id FROM ride_migrations WHERE id = 'legacy-taxi-v1'")
        .get()
    )
      return;
    const statuses = {
      placed: "REQUESTED",
      searching: "SEARCHING_DRIVER",
      assigned: "SEARCHING_DRIVER",
      accepted: "DRIVER_ASSIGNED",
      at_pickup: "DRIVER_ARRIVED",
      in_progress: "TRIP_STARTED",
      completed: "TRIP_COMPLETED",
      cancelled: "CANCELLED",
    };
    this.store.transaction((state) => {
      for (const order of orders.filter((order) => order.type === "taxi")) {
        if (state.rides.some((ride) => ride.id === order.id)) continue;
        state.rides.push({
          id: order.id,
          legacyRecord: structuredClone(order),
          customerId: order.customerId || "customer-1",
          driverId: order.driverId || null,
          requestId: order.requestId || `legacy-${order.id}`,
          status: statuses[order.status] || "CANCELLED",
          pickup: { ...order.pickupCoordinates, label: order.pickup },
          destination: { label: order.destination },
          route: null,
          approach: null,
          category: order.serviceDetails?.vehicleType || "economy",
          categoryName: "Legacy ride",
          estimatedFare: order.total,
          finalFare: order.status === "completed" ? order.total : null,
          paymentMethod: "legacy",
          paymentStatus: "UNRECORDED",
          commissionRate: 0.15,
          pin: order.pin,
          excludedDriverIds: [],
          offerExpiresAt: order.status === "assigned" ? Date.now() : null,
          timestamps: {},
          events: order.events || [],
          disputes: [],
          createdAt: order.createdAt,
          updatedAt: order.createdAt,
        });
      }
      this.store.database
        .prepare("INSERT INTO ride_migrations VALUES ('legacy-taxi-v1')")
        .run();
    });
  }

  eligible(state, pickup, category, excluded = [], currentRideId = null) {
    const delivery = this.deliveryState();
    return new DriverGeoIndex(delivery.drivers)
      .near(pickup)
      .filter(
        (driver) =>
          ["taxi", "both"].includes(driver.role) &&
          (!this.finance || this.finance.canReceive(driver, "taxi")) &&
          (!driver.userId ||
            driver.userId !==
              state.rides.find((ride) => ride.id === currentRideId)?.customerId) &&
          (driver.rideCategories || ["economy"]).includes(category) &&
          (!driver.fleetProfile?.taxiZoneIds?.length ||
            driver.fleetProfile.taxiZoneIds.includes(
              zoneAt(state.settings.zones, pickup)?.id,
            )) &&
          !excluded.includes(driver.id) &&
          !state.rides.some(
            (ride) =>
              ride.id !== currentRideId && ride.driverId === driver.id && !finished(ride),
          ) &&
          !(state.packages || []).some(
            (delivery) => delivery.riderId === driver.id && !packageClosed(delivery),
          ) &&
          !delivery.orders.some(
            (order) =>
              order.driverId === driver.id &&
              !["completed", "cancelled"].includes(order.status),
          ),
      );
  }

  async ranked(state, pickup, category, excluded = [], currentRideId = null) {
    const drivers = this.eligible(state, pickup, category, excluded, currentRideId).slice(
      0,
      8,
    );
    const results = await Promise.allSettled(
      drivers.map(async (driver) => ({
        driver,
        route: await this.route(driver.location, pickup, { allowZeroDistance: true }),
      })),
    );
    return results
      .filter((result) => result.status === "fulfilled")
      .map((result) => result.value)
      .sort((a, b) => {
        const priority =
          a.driver.fleetProfile?.prioritizeTaxi || b.driver.fleetProfile?.prioritizeTaxi;
        return (
          (priority
            ? Number(b.driver.fleetProfile?.category === "COMPANY_FLEET") -
              Number(a.driver.fleetProfile?.category === "COMPANY_FLEET")
            : 0) || a.route.durationSeconds - b.route.durationSeconds
        );
      });
  }

  inZone(state, point) {
    return pointInServiceArea(state.settings.zones, point);
  }

  discovery(pickup, category = "economy") {
    coordinates(pickup);
    if (!rideCategories[category]) throw new Error("Invalid ride category");
    return this.eligible(this.store.read(), pickup, category).map((driver) => ({
      sourceId: driver.id,
      latitude: Math.round(driver.location.latitude * 1000) / 1000,
      longitude: Math.round(driver.location.longitude * 1000) / 1000,
      heading: driver.location.heading || 0,
      updatedAt: driver.location.updatedAt,
    }));
  }

  async quote(user, payload) {
    if (user.role !== "customer") throw new Error("Customer account required");
    const state = this.store.read();
    const pickup = {
      ...coordinates(payload.pickup),
      label: text(payload.pickup.label, "Pickup"),
      directions: payload.pickup.directions
        ? text(payload.pickup.directions, "Pickup directions")
        : "",
    };
    const destination = {
      ...coordinates(payload.destination),
      label: text(payload.destination.label, "Destination"),
      directions: payload.destination.directions
        ? text(payload.destination.directions, "Destination directions")
        : "",
    };
    if (!this.inZone(state, pickup) || !this.inZone(state, destination))
      throw new Error("Pickup or destination is outside the configured service zones");
    const route = await this.route(pickup, destination);
    const fares = state.settings.fares || rideCategories;
    const discoveryCategory = payload.category || "economy";
    if (!rideCategories[discoveryCategory]) throw new Error("Invalid ride category");
    const nearby = await this.ranked(state, pickup, discoveryCategory);
    const quote = {
      id: randomUUID(),
      customerId: user.id,
      pickup,
      destination,
      route,
      expiresAt: Date.now() + 120000,
      categories: Object.entries(fares).map(([id, category]) => {
        const total = Math.round(
          Math.max(
            category.minimumFare || 0,
            category.base +
              (route.distanceMetres / 1000) * category.perKm +
              (route.durationSeconds / 60) * (category.perMinute || 0) +
              category.bookingFee +
              (zoneAt(state.settings.zones, pickup)?.adjustment || 0),
          ),
        );
        const policy = {
          waitingPerMinute: category.waitingPerMinute || 0,
          freeWaitingMinutes: category.freeWaitingMinutes ?? 3,
          maximumWaitingFee: category.maximumWaitingFee || 0,
          cancellationFee: category.cancellationFee || 0,
        };
        return {
          id,
          name: category.name,
          seats: category.seats,
          total,
          breakdown: {
            subtotal: total - category.bookingFee,
            deliveryFee: 0,
            serviceFee: category.bookingFee,
            total,
          },
          policy,
          walletReserve: Math.max(
            total + policy.maximumWaitingFee,
            policy.cancellationFee,
          ),
        };
      }),
      nearby: nearby.map(({ driver, route: approach }) => ({
        // Approximate grid locations and ephemeral IDs conceal identity before acceptance.
        id: randomUUID(),
        latitude: Math.round(driver.location.latitude * 1000) / 1000,
        longitude: Math.round(driver.location.longitude * 1000) / 1000,
        heading: driver.location.heading || 0,
        updatedAt: driver.location.updatedAt,
        distanceMetres: approach.distanceMetres,
        durationSeconds: approach.durationSeconds,
      })),
    };
    this.finance?.taxiQuote(quote, fares);
    if (this.quotes.size > 1000)
      for (const [id, saved] of this.quotes)
        if (saved.expiresAt < Date.now()) this.quotes.delete(id);
    this.quotes.set(quote.id, quote);
    return quote;
  }

  prepaidEarnings(state, ride) {
    if (ride.financeSnapshot) return;
    entry(state, `${ride.id}:earning`, {
      kind: "driver_earning",
      environment: ride.paymentEnvironment,
      payable: true,
      driverId: ride.driverId,
      rideId: ride.id,
      amount: partnerEarning(
        ride.compensationPolicy,
        ride.finalFare,
        ride.commissionRate,
      ),
    });
    if (ride.compensationPolicy?.category === "COMPANY_FLEET")
      entry(state, `${ride.id}:fleet-revenue`, {
        kind: "company_delivery_revenue",
        environment: ride.paymentEnvironment,
        driverId: ride.driverId,
        rideId: ride.id,
        amount: ride.finalFare,
      });
  }

  async create(user, payload, sessionValid = () => true) {
    if (user.role !== "customer") throw new Error("Customer account required");
    const requestId = text(payload.requestId, "Request ID");
    const previous = this.store
      .read()
      .rides.find((ride) => ride.customerId === user.id && ride.requestId === requestId);
    if (previous) return this.visibleRide(previous, user);
    const deferred = Boolean(this.paymentWorkflow) && !payload.paymentIntentId;
    if (
      !deferred &&
      (payload.requiresPayment || this.payments?.config.walletFirst) &&
      !payload.paymentIntentId
    )
      throw Object.assign(new Error("Complete verified checkout before booking"), {
        status: 402,
      });
    const payment = this.payments?.authorize(user, payload, "taxi");
    const quote = payment?.quoteSnapshot || this.quotes.get(payload.quoteId);
    if (
      !quote ||
      quote.customerId !== user.id ||
      (!payment && quote.expiresAt < Date.now())
    )
      throw new Error("Your fare estimate expired. Preview the route again.");
    const category = quote.categories.find((item) => item.id === payload.category);
    if (!category) throw new Error("Select a valid ride category");
    if (
      !deferred &&
      category.financeSnapshot &&
      payload.paymentMethod === "cash" &&
      !category.financeSnapshot.cashEnabled
    )
      throw new Error("Cash is disabled. Choose verified wallet or direct checkout");
    if (
      !deferred &&
      this.finance?.active() &&
      !payment &&
      payload.paymentMethod !== "cash"
    )
      throw new Error("Complete verified wallet or direct checkout before booking");
    if (!deferred && !["cash", "wallet"].includes(payload.paymentMethod) && !payment)
      throw new Error("Select Cash or Wallet");
    const current = this.store.read();
    const ranked = await this.ranked(current, quote.pickup, category.id);
    const ride = await this.commit((state) => {
      if (!sessionValid()) throw new Error("Session expired");
      const retry = state.rides.find(
        (ride) => ride.customerId === user.id && ride.requestId === requestId,
      );
      if (retry) return retry;
      if (state.rides.some((ride) => ride.customerId === user.id && !finished(ride)))
        throw new Error("You already have an active ride");
      if (
        !deferred &&
        !payment &&
        payload.paymentMethod === "wallet" &&
        walletBalance(state, user.id) < category.walletReserve
      )
        throw new Error("Insufficient wallet balance. Choose cash or fund your wallet.");
      const ride = {
        id: randomUUID(),
        requestId,
        customerId: user.id,
        driverId: null,
        status: "REQUESTED",
        pickup: quote.pickup,
        destination: quote.destination,
        route: quote.route,
        category: category.id,
        categoryName: category.name,
        estimatedFare: category.total,
        financeSnapshot: category.financeSnapshot,
        holdAmount: category.walletReserve,
        farePolicy: category.policy,
        finalFare: null,
        commissionRate: state.settings.commission,
        paymentEnvironment: financialEnvironment(),
        paymentWorkflowVersion: deferred ? 3 : undefined,
        paymentMethod: deferred ? "deferred" : payload.paymentMethod,
        paymentStatus: deferred
          ? "NOT_DUE"
          : payload.paymentMethod === "cash"
            ? "CASH_DUE_ON_COMPLETION"
            : "HELD",
        pin: String(randomInt(1000, 10000)),
        excludedDriverIds: [],
        offerExpiresAt: null,
        createdAt: stamp(),
        updatedAt: stamp(),
        timestamps: {},
        events: [],
        disputes: [],
      };
      transition(ride, "REQUESTED", user);
      transition(ride, "SEARCHING_DRIVER", user);
      state.rides.push(ride);
      if (payment)
        this.payments.bind(this.payments.authorize(user, payload, "taxi"), ride, "taxi");
      if (!deferred && !payment && payload.paymentMethod === "wallet")
        entry(state, `${ride.id}:hold`, {
          kind: "wallet_hold",
          customerId: user.id,
          rideId: ride.id,
          amount: category.walletReserve,
        });
      const next = ranked.find((item) =>
        this.eligible(state, ride.pickup, ride.category, [], ride.id).some(
          (driver) => driver.id === item.driver.id,
        ),
      );
      if (next) this.offer(ride, next, user);
      return ride;
    });
    return this.visibleRide(ride, user);
  }

  offer(ride, candidate, actor) {
    ride.driverId = candidate.driver.id;
    ride.compensationPolicy = compensationSnapshot(candidate.driver, ride.commissionRate);
    ride.commissionRate = ride.compensationPolicy.commissionRate;
    ride.approach = candidate.route;
    ride.offerExpiresAt = Date.now() + 30000;
    ride.events.push({
      status: "SEARCHING_DRIVER",
      at: stamp(),
      actor: actor.id,
      action: "OFFERED",
      driverId: ride.driverId,
    });
  }

  async reconcile() {
    for (const saved of this.store
      .read()
      .rides.filter((ride) => ride.status === "SEARCHING_DRIVER")) {
      if (!Number.isFinite(saved.pickup.latitude)) continue;
      const driver = this.deliveryState().drivers.find(
        (driver) => driver.id === saved.driverId,
      );
      if (
        saved.driverId &&
        saved.offerExpiresAt > Date.now() &&
        driver?.online &&
        driver.approved &&
        !driver.suspended &&
        driver.location &&
        Date.now() - driver.location.updatedAt <= 120000
      )
        continue;
      const excluded = [
        ...saved.excludedDriverIds,
        ...(saved.driverId ? [saved.driverId] : []),
      ];
      const next = (
        await this.ranked(
          this.store.read(),
          saved.pickup,
          saved.category,
          excluded,
          saved.id,
        )
      )[0];
      await this.commit((state) => {
        const ride = state.rides.find((ride) => ride.id === saved.id);
        if (ride.status !== "SEARCHING_DRIVER") return;
        if (
          ride.driverId !== saved.driverId ||
          ride.offerExpiresAt !== saved.offerExpiresAt
        )
          return;
        ride.excludedDriverIds = excluded;
        ride.driverId = null;
        ride.offerExpiresAt = null;
        if (
          next &&
          this.eligible(state, ride.pickup, ride.category, excluded, ride.id).some(
            (driver) => driver.id === next.driver.id,
          )
        )
          this.offer(ride, next, { id: "dispatch" });
      });
    }
  }

  async action(user, payload, sessionValid = () => true) {
    const saved = this.store.read().rides.find((ride) => ride.id === payload.id);
    if (!saved) throw new Error("Ride not found");
    let candidate;
    if (payload.action === "assign") {
      if (user.role !== "admin") throw new Error("Admin access required");
      candidate = (
        await this.ranked(this.store.read(), saved.pickup, saved.category, [], saved.id)
      ).find((item) => item.driver.id === payload.driverId);
      if (!candidate)
        throw new Error("Driver is unavailable or has no driving route to pickup");
    }
    const result = await this.commit((state) => {
      if (!sessionValid()) throw new Error("Session expired");
      const ride = state.rides.find((ride) => ride.id === payload.id);
      const isCustomer = user.role === "customer" && ride.customerId === user.id;
      const isDriver = user.role === "partner" && ride.driverId === user.driverId;
      const isAdmin = user.role === "admin";
      if (!isCustomer && !isDriver && !isAdmin)
        throw new Error("You cannot access this ride");
      if (
        ride.paymentMethod === "legacy" &&
        !["cancel", "dispute", "resolve"].includes(payload.action)
      )
        throw new Error(
          "This legacy ride has no confirmed route/payment. Review it with support before creating a new mapped ride.",
        );
      const driver = this.deliveryState().drivers.find(
        (driver) => driver.id === ride.driverId,
      );
      switch (payload.action) {
        case "accept":
          if (
            this.finance &&
            !this.finance.canReceive(
              this.deliveryState().drivers.find((row) => row.id === user.driverId) || {},
              "taxi",
            )
          )
            throw new Error("Renew your taxi subscription before accepting a new trip");
          if (
            !isDriver ||
            ride.status !== "SEARCHING_DRIVER" ||
            ride.offerExpiresAt <= Date.now() ||
            !driver?.online ||
            !driver.approved ||
            driver.suspended ||
            !driver.location ||
            Date.now() - driver.location.updatedAt > 120000
          )
            throw new Error("Ride offer is no longer available");
          transition(ride, "DRIVER_ASSIGNED", user);
          ride.offerExpiresAt = null;
          break;
        case "decline":
          if (!isDriver || ride.status !== "SEARCHING_DRIVER")
            throw new Error("Only pending offers can be declined");
          ride.excludedDriverIds.push(ride.driverId);
          ride.driverId = null;
          ride.offerExpiresAt = null;
          break;
        case "approach":
          if (!isDriver || ride.status !== "DRIVER_ASSIGNED")
            throw new Error("Accept the ride first");
          transition(ride, "DRIVER_ARRIVING", user);
          break;
        case "arrive":
          if (
            !isDriver ||
            !["DRIVER_ASSIGNED", "DRIVER_ARRIVING"].includes(ride.status) ||
            !driver?.location ||
            driver.location.demo ||
            Date.now() - driver.location.updatedAt > 120000 ||
            distanceMetres(driver.location, ride.pickup) > 200
          )
            throw new Error(
              "Share fresh GPS within 200 metres of pickup before confirming arrival",
            );
          transition(ride, "DRIVER_ARRIVED", user);
          break;
        case "start":
          if (!isDriver || ride.status !== "DRIVER_ARRIVED" || payload.pin !== ride.pin)
            throw new Error("Arrival and the correct customer PIN are required");
          ride.waitingFee = Math.round(
            Math.min(
              ride.farePolicy?.maximumWaitingFee || 0,
              Math.ceil(
                Math.max(
                  0,
                  (Date.now() - Date.parse(ride.timestamps.DRIVER_ARRIVED)) / 60000 -
                    (ride.farePolicy?.freeWaitingMinutes ?? 3),
                ),
              ) * (ride.farePolicy?.waitingPerMinute || 0),
            ),
          );
          transition(ride, "TRIP_STARTED", user);
          break;
        case "arrive-destination":
        case "complete":
          if (ride.paymentWorkflowVersion === 3) {
            if (!isDriver)
              throw new Error("Only the assigned driver can confirm destination arrival");
            this.paymentWorkflow.arrive(ride, "taxi", user, driver);
            break;
          }
          if (ride.status === "TRIP_COMPLETED" && isDriver) break;
          if (!isDriver || ride.status !== "TRIP_STARTED")
            throw new Error("Only the assigned driver can complete a started trip");
          ride.finalFare = ride.estimatedFare + (ride.waitingFee || 0);
          transition(ride, "TRIP_COMPLETED", user);
          postOperationalAccruals(state, ride, "taxi");
          if (ride.paymentId) {
            const payable = this.payments.settle(state, ride, ride.finalFare);
            if (payable) this.prepaidEarnings(state, ride);
          } else if (ride.paymentMethod === "wallet") {
            entry(state, `${ride.id}:release`, {
              kind: "wallet_release",
              customerId: ride.customerId,
              rideId: ride.id,
              amount: ride.holdAmount ?? ride.estimatedFare,
            });
            entry(state, `${ride.id}:capture`, {
              kind: "wallet_capture",
              customerId: ride.customerId,
              rideId: ride.id,
              amount: ride.finalFare,
            });
            entry(state, `${ride.id}:earning`, {
              kind: "driver_earning",
              payable:
                ride.paymentMethod === "wallet" ||
                ride.compensationPolicy?.category === "COMPANY_FLEET",
              driverId: ride.driverId,
              rideId: ride.id,
              amount: partnerEarning(
                ride.compensationPolicy,
                ride.finalFare,
                ride.commissionRate,
              ),
            });
            if (ride.compensationPolicy?.category === "COMPANY_FLEET")
              entry(state, `${ride.id}:fleet-revenue`, {
                kind: "company_delivery_revenue",
                driverId: ride.driverId,
                rideId: ride.id,
                amount: ride.finalFare,
              });
            ride.paymentStatus = "PAID";
          } else {
            ride.paymentStatus = "CASH_DUE";
            entry(state, `${ride.id}:cash-due`, {
              kind: "cash_due",
              driverId: ride.driverId,
              rideId: ride.id,
              amount: ride.finalFare,
            });
          }
          break;
        case "cash-collected":
          if (
            !isDriver ||
            !["TRIP_COMPLETED", "CANCELLED"].includes(ride.status) ||
            (ride.status === "CANCELLED" && !(ride.finalFare > 0)) ||
            ride.paymentMethod !== "cash"
          )
            throw new Error("Only the assigned driver can confirm cash after completion");
          if (ride.financeSnapshot) {
            ride.paymentStatus = "CASH_COLLECTED";
            break;
          }
          entry(state, `${ride.id}:cash-collected`, {
            kind: "cash_collected",
            rideId: ride.id,
            driverId: ride.driverId,
            amount: ride.finalFare,
          });
          entry(state, `${ride.id}:commission`, {
            kind:
              ride.compensationPolicy?.category === "COMPANY_FLEET"
                ? "company_cash_receivable"
                : "commission_receivable",
            rideId: ride.id,
            driverId: ride.driverId,
            amount:
              ride.compensationPolicy?.category === "COMPANY_FLEET"
                ? ride.finalFare
                : Math.round(ride.finalFare * ride.commissionRate),
          });
          entry(state, `${ride.id}:earning`, {
            kind: "driver_earning",
            payable:
              ride.paymentMethod === "wallet" ||
              ride.compensationPolicy?.category === "COMPANY_FLEET",
            driverId: ride.driverId,
            rideId: ride.id,
            amount:
              ride.status === "CANCELLED" &&
              ride.compensationPolicy?.category === "COMPANY_FLEET"
                ? 0
                : partnerEarning(
                    ride.compensationPolicy,
                    ride.finalFare,
                    ride.commissionRate,
                  ),
          });
          if (ride.compensationPolicy?.category === "COMPANY_FLEET")
            entry(state, `${ride.id}:fleet-revenue`, {
              kind: "company_delivery_revenue",
              driverId: ride.driverId,
              rideId: ride.id,
              amount: ride.finalFare,
            });
          ride.paymentStatus = "CASH_COLLECTED";
          break;
        case "cancel":
          if (
            ride.paymentWorkflowVersion === 3 &&
            ride.status === "ARRIVED_AWAITING_PAYMENT"
          )
            throw new Error(
              "This completed journey has an outstanding fare. Contact support to raise a dispute.",
            );
          if (
            !(isCustomer || isAdmin) ||
            ["TRIP_STARTED", "TRIP_COMPLETED", "CANCELLED"].includes(ride.status)
          )
            throw new Error(
              "Cancellation is available before trip start; contact support for an active trip",
            );
          const cancellationFee =
            isCustomer && ride.timestamps.DRIVER_ASSIGNED
              ? ride.farePolicy?.cancellationFee || 0
              : 0;
          ride.cancellationFee = cancellationFee;
          ride.finalFare = cancellationFee;
          transition(ride, "CANCELLED", user, {
            reason: text(
              payload.reason || "Cancelled before trip start",
              "Cancellation reason",
            ),
          });
          ride.offerExpiresAt = null;
          if (ride.paymentId) {
            const payable = this.payments.settle(state, ride, cancellationFee);
            if (cancellationFee > 0 && ride.driverId)
              entry(state, `${ride.id}:earning`, {
                kind: "driver_earning",
                environment: ride.paymentEnvironment,
                payable,
                rideId: ride.id,
                driverId: ride.driverId,
                amount: partnerEarning(
                  ride.compensationPolicy,
                  cancellationFee,
                  ride.commissionRate,
                ),
              });
            postOperationalAccruals(state, ride, "taxi");
            break;
          }
          if (ride.paymentMethod === "wallet")
            entry(state, `${ride.id}:release`, {
              kind: "wallet_release",
              customerId: ride.customerId,
              rideId: ride.id,
              amount: ride.holdAmount ?? ride.estimatedFare,
            });
          if (cancellationFee > 0) {
            entry(state, `${ride.id}:cancellation-fee`, {
              kind: ride.paymentMethod === "wallet" ? "wallet_capture" : "cash_due",
              customerId: ride.customerId,
              driverId: ride.driverId,
              rideId: ride.id,
              amount: cancellationFee,
              source: "cancellation_fee",
            });
            if (
              ride.paymentMethod === "wallet" &&
              ride.compensationPolicy?.category !== "COMPANY_FLEET"
            )
              entry(state, `${ride.id}:earning`, {
                kind: "driver_earning",
                rideId: ride.id,
                driverId: ride.driverId,
                payable: true,
                amount: partnerEarning(
                  ride.compensationPolicy,
                  cancellationFee,
                  ride.commissionRate,
                ),
              });
          }
          if (
            cancellationFee > 0 &&
            ride.paymentMethod === "wallet" &&
            ride.compensationPolicy?.category === "COMPANY_FLEET"
          )
            entry(state, `${ride.id}:fleet-revenue`, {
              kind: "company_delivery_revenue",
              rideId: ride.id,
              driverId: ride.driverId,
              amount: cancellationFee,
              source: "cancellation_fee",
            });
          postOperationalAccruals(state, ride, "taxi");
          ride.paymentStatus =
            cancellationFee > 0
              ? ride.paymentMethod === "wallet"
                ? "CANCELLATION_FEE_PAID"
                : "CASH_DUE"
              : "CANCELLED";
          break;
        case "assign":
          if (
            !isAdmin ||
            ![
              "REQUESTED",
              "SEARCHING_DRIVER",
              "DRIVER_ASSIGNED",
              "DRIVER_ARRIVING",
            ].includes(ride.status)
          )
            throw new Error("This trip can no longer be reassigned");
          if (
            !this.eligible(state, ride.pickup, ride.category, [], ride.id).some(
              (driver) => driver.id === candidate.driver.id,
            )
          )
            throw new Error("Driver became unavailable");
          transition(ride, "SEARCHING_DRIVER", user, {
            action: "ADMIN_REASSIGN",
            previousDriverId: ride.driverId,
          });
          this.offer(ride, candidate, user);
          break;
        case "dispute":
          ride.disputes.push({
            id: randomUUID(),
            reason: text(payload.reason, "Dispute reason"),
            createdAt: stamp(),
            by: user.id,
            status: "OPEN",
          });
          break;
        case "resolve": {
          if (!isAdmin) throw new Error("Admin access required");
          const dispute = ride.disputes.find(
            (item) => item.id === payload.disputeId && item.status === "OPEN",
          );
          if (!dispute) throw new Error("Open dispute not found");
          dispute.status = "RESOLVED";
          dispute.resolution = text(payload.reason, "Resolution");
          dispute.resolvedAt = stamp();
          dispute.resolvedBy = user.id;
          break;
        }
        case "reconcile-cash":
          if (!isAdmin || ride.paymentStatus !== "CASH_COLLECTED")
            throw new Error("Only collected cash can be reconciled by admin");
          entry(state, `${ride.id}:commission-settled`, {
            kind:
              ride.compensationPolicy?.category === "COMPANY_FLEET"
                ? "company_cash_settled"
                : "commission_settled",
            rideId: ride.id,
            driverId: ride.driverId,
            amount:
              ride.compensationPolicy?.category === "COMPANY_FLEET"
                ? ride.finalFare
                : Math.round(ride.finalFare * ride.commissionRate),
            actor: user.id,
            note: text(payload.reason, "Reconciliation reference"),
          });
          break;
        default:
          throw new Error("Unknown ride action");
      }
      return ride;
    });
    return this.visibleRide(result, user);
  }

  async feedback(user, payload, sessionValid = () => true) {
    if (
      user.role !== "customer" ||
      !Number.isInteger(payload.rating) ||
      payload.rating < 1 ||
      payload.rating > 5 ||
      (payload.comment !== undefined &&
        (typeof payload.comment !== "string" || payload.comment.length > 1000))
    )
      throw new Error("Choose a rating from 1 to 5 and a comment up to 1000 characters");
    const result = await this.commit((state) => {
      if (!sessionValid()) throw new Error("Session expired");
      const ride = state.rides.find(
        (item) => item.id === payload.rideId && item.customerId === user.id,
      );
      if (!ride || ride.status !== "TRIP_COMPLETED")
        throw new Error("Feedback is available only for your completed trip");
      if (ride.feedback) throw new Error("This trip has already been rated");
      ride.feedback = {
        rating: payload.rating,
        comment: (payload.comment || "").trim(),
        createdAt: stamp(),
      };
      return ride;
    });
    return this.visibleRide(result, user);
  }

  visibleRide(ride, user) {
    const output = structuredClone(ride);
    if (user.role === "partner" && canCommunicate(ride, user))
      output.customer = this.customerProfile?.(ride.customerId) || undefined;
    if (user.role === "partner")
      output.estimatedPartnerEarning =
        ride.status === "CANCELLED" &&
        ride.compensationPolicy?.category === "COMPANY_FLEET"
          ? 0
          : partnerEarning(
              ride.compensationPolicy,
              ride.finalFare ?? ride.estimatedFare,
              ride.commissionRate,
            );
    if (user.role === "partner" && ride.financeSnapshot)
      output.estimatedPartnerEarning =
        ride.compensationPolicy?.category === "COMPANY_FLEET"
          ? this.finance.companyEarningKobo(
              ride.compensationPolicy,
              ride.financeSnapshot.partnerKobo,
            ) / 100
          : ride.financeSnapshot.partnerKobo / 100;
    if (user.role === "customer") delete output.compensationPolicy;
    if (user.role !== "admin") delete output.legacyRecord;
    delete output.excludedDriverIds;
    if (user.role !== "admin")
      output.events = output.events.map(
        ({ driverId, previousDriverId, ...event }) => event,
      );
    if (user.role !== "customer") delete output.pin;
    if (user.role === "customer" && !accepted(ride)) {
      output.matchingStatus =
        ride.status === "SEARCHING_DRIVER"
          ? ride.driverId && ride.offerExpiresAt > Date.now()
            ? "AWAITING_ACCEPTANCE"
            : "WAITING_FOR_AVAILABLE_DRIVER"
          : null;
      output.driverId = null;
      delete output.approach;
    }
    const driver = this.deliveryState().drivers.find(
      (driver) => driver.id === ride.driverId,
    );
    if (accepted(ride) && driver && !finished(ride))
      output.driver = {
        id: driver.id,
        name: driver.name,
        profilePhoto:
          typeof driver.profilePhoto === "string" &&
          driver.profilePhoto.startsWith("/api/")
            ? driver.profilePhoto
            : null,
        vehicle: driver.vehicle,
        registration:
          driver.registration ||
          driver.vehicle.split("·")[1]?.trim() ||
          "Registration not provided",
        rating: driver.rating,
        location: driver.location?.demo ? null : driver.location,
      };
    return output;
  }

  view(user) {
    const state = this.store.read();
    const rides = state.rides.filter(
      (ride) =>
        user.role === "admin" ||
        ride.customerId === user.id ||
        (user.role === "partner" && ride.driverId === user.driverId),
    );
    const activeIds = new Set(
      rides.filter((ride) => canCommunicate(ride, user)).map((ride) => ride.id),
    );
    return {
      serverTime: Date.now(),
      rides: rides
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((ride) => this.visibleRide(ride, user)),
      messages: state.messages.filter((message) => activeIds.has(message.rideId)),
      paymentEnvironment: financialEnvironment(),
      walletBalance:
        user.role === "customer"
          ? this.finance?.active()
            ? this.finance.ledger.balance("CUSTOMER_WALLET", user.id) / 100
            : walletBalance(state, user.id)
          : null,
      ledger:
        this.finance?.active() && user.role === "customer"
          ? this.finance.customerLedger(user.id)
          : state.ledger.filter(
              (entry) =>
                inFinancialEnvironment(entry) &&
                (user.role === "admin" ||
                  entry.customerId === user.id ||
                  (user.role === "partner" && entry.driverId === user.driverId)),
            ),
      settings: state.settings,
      drivers:
        user.role === "admin"
          ? this.deliveryState().drivers.map(
              ({
                id,
                name,
                location,
                locationHistory,
                approved,
                online,
                suspended,
                vehicle,
                rideCategories,
              }) => ({
                id,
                name,
                location: location?.demo ? null : location,
                history:
                  process.env.RETAIN_DRIVER_LOCATION_HISTORY === "true"
                    ? (locationHistory || []).filter(
                        (point) => Date.now() - point.updatedAt < 3600000,
                      )
                    : [],
                approved,
                online,
                suspended,
                vehicle,
                rideCategories,
              }),
            )
          : [],
    };
  }

  message(user, payload) {
    return this.store.transaction((state) => {
      const ride = state.rides.find((ride) => ride.id === payload.rideId);
      if (!ride || !canCommunicate(ride, user))
        throw new Error(
          "Messaging is available only to this active ride's customer and driver",
        );
      const requestId = text(payload.requestId, "Message request ID");
      const previous = state.messages.find(
        (message) => message.requestId === requestId && message.senderId === user.id,
      );
      if (previous) return previous;
      const message = {
        id: randomUUID(),
        rideId: ride.id,
        senderId: user.id,
        senderRole: user.role,
        body: text(payload.body, "Message"),
        requestId,
        createdAt: stamp(),
      };
      state.messages.push(message);
      return message;
    });
  }

  settings(user, payload) {
    if (user.role !== "admin") throw new Error("Admin access required");
    return this.store.transaction((state) => {
      if (payload.fares) {
        for (const [id, fare] of Object.entries(payload.fares)) {
          if (
            !rideCategories[id] ||
            ![
              fare.base,
              fare.perKm,
              fare.bookingFee,
              fare.perMinute ?? 0,
              fare.minimumFare ?? 0,
              fare.waitingPerMinute ?? 0,
              fare.maximumWaitingFee ?? 0,
              fare.cancellationFee ?? 0,
            ].every((value) => Number.isFinite(value) && value >= 0 && value <= 100000)
          )
            throw new Error("Invalid ride fare configuration");
          for (const field of ["maximumWaitingFee", "cancellationFee"])
            if (fare[field] !== undefined && !Number.isSafeInteger(fare[field]))
              throw new Error(
                "Maximum waiting and cancellation fees must be whole naira amounts",
              );
          if (
            fare.freeWaitingMinutes !== undefined &&
            (!Number.isSafeInteger(fare.freeWaitingMinutes) ||
              fare.freeWaitingMinutes < 0 ||
              fare.freeWaitingMinutes > 60)
          )
            throw new Error("Free waiting time must be between 0 and 60 whole minutes");
          if (fare.waitingPerMinute > 0 && !(fare.maximumWaitingFee > 0))
            throw new Error(
              "Configure a maximum waiting fee before enabling waiting charges",
            );
        }
        state.settings.fares = Object.fromEntries(
          Object.entries(rideCategories).map(([id, defaults]) => [
            id,
            {
              ...defaults,
              ...state.settings.fares?.[id],
              ...payload.fares[id],
              name: defaults.name,
              seats: defaults.seats,
            },
          ]),
        );
      }
      if (payload.commission !== undefined) {
        if (
          !Number.isFinite(payload.commission) ||
          payload.commission < 0 ||
          payload.commission > 0.5
        )
          throw new Error("Commission must be between 0 and 50%");
        state.settings.commission = payload.commission;
      }
      if (payload.zones) {
        if (!Array.isArray(payload.zones) || payload.zones.length > 20)
          throw new Error("Use up to 20 service zones");
        state.settings.zones = payload.zones.map((zone) => {
          coordinates(zone);
          if (
            !Number.isFinite(zone.radiusMetres) ||
            zone.radiusMetres < 500 ||
            zone.radiusMetres > 200000 ||
            !Number.isFinite(zone.adjustment || 0) ||
            (zone.adjustment || 0) < 0 ||
            (zone.adjustment || 0) > 100000
          )
            throw new Error("Invalid zone radius");
          return {
            ...coordinates(zone),
            radiusMetres: zone.radiusMetres,
            name: text(zone.name, "Zone name"),
            id: text(zone.id || zone.name, "Zone ID"),
            enabled: zone.enabled !== false,
            restricted: zone.restricted === true,
            adjustment: zone.adjustment || 0,
          };
        });
      }
      state.settings.updatedBy = user.id;
      state.settings.updatedAt = stamp();
      return state.settings;
    });
  }

  credit(user, payload) {
    if (user.role !== "admin") throw new Error("Admin access required");
    const reference = text(payload.reference, "Verified funding reference");
    const customerId = text(payload.customerId, "Customer ID");
    if (
      !Number.isSafeInteger(payload.amount) ||
      payload.amount < 1 ||
      payload.amount > 1000000
    )
      throw new Error("Credit must be a whole amount between ₦1 and ₦1,000,000");
    return this.store.transaction((state) => {
      const operationKey = `funding:${reference}`;
      const previous = state.ledger.find((entry) => entry.operationKey === operationKey);
      if (
        previous &&
        (previous.customerId !== customerId || previous.amount !== payload.amount)
      )
        throw new Error("Funding reference already used for a different credit");
      entry(state, operationKey, {
        kind: "wallet_credit",
        customerId,
        amount: payload.amount,
        actor: user.id,
        reference,
      });
      return { walletBalance: walletBalance(state, customerId) };
    });
  }
}
