import { compensationSnapshot, partnerEarning } from "./partner-finance.js";
import { pointInServiceArea, zoneAt } from "./service-zones.js";
import { postOperationalAccruals } from "./operational-accounting.js";
import { randomUUID, randomInt, timingSafeEqual } from "node:crypto";
import {
  coordinates,
  distanceMetres,
  drivingRoute,
  DriverGeoIndex,
} from "./ride-providers.js";
import { walletBalance, financialEnvironment, postLedger } from "./finance.js";
import {
  packageClosed,
  packageAccepted,
  packagePickedUp,
  packageTarget,
  canPackageCommunicate,
  requiredText,
  validatePackage,
} from "./package-rules.js";

const stamp = () => new Date().toISOString();
const safeCode = (actual, expected) =>
  typeof actual === "string" &&
  /^\d{6}$/.test(actual) &&
  actual.length === expected.length &&
  timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
const stages = [
  "REQUESTED",
  "SEARCHING_RIDER",
  "RIDER_ASSIGNED",
  "RIDER_ARRIVING",
  "RIDER_ARRIVED",
  "PACKAGE_PICKED_UP",
  "IN_TRANSIT",
  "ARRIVED_AT_DESTINATION",
  "DELIVERED",
  "CANCELLED",
  "FAILED_DELIVERY",
];

function record(delivery, actor, action, details = {}) {
  const at = stamp();
  delivery.updatedAt = at;
  delivery.events.push({
    at,
    actor: actor.id,
    status: delivery.status,
    action,
    ...details,
  });
}

function transition(delivery, status, actor, details) {
  if (!stages.includes(status)) throw new Error("Invalid delivery state");
  delivery.status = status;
  if (["PACKAGE_PICKED_UP", "FAILED_DELIVERY"].includes(status)) delivery.approach = null;
  delivery.timestamps[status] = stamp();
  record(delivery, actor, "STATE_CHANGED", details);
}

export class PackageEngine {
  constructor(store, deliveryState, route = drivingRoute) {
    this.store = store;
    this.deliveryState = deliveryState;
    this.route = route;
    this.commit = (operation) => store.transaction(operation);
    this.quotes = new Map();
  }

  migrateLegacy(orders) {
    if (
      this.store.database
        .prepare("SELECT id FROM ride_migrations WHERE id='legacy-packages-v1'")
        .get()
    )
      return;
    const statuses = {
      placed: "REQUESTED",
      searching: "SEARCHING_RIDER",
      assigned: "SEARCHING_RIDER",
      accepted: "RIDER_ASSIGNED",
      at_pickup: "RIDER_ARRIVED",
      in_progress: "IN_TRANSIT",
      completed: "DELIVERED",
      cancelled: "CANCELLED",
    };
    this.store.transaction((state) => {
      for (const order of orders.filter((order) => order.type === "package")) {
        if (state.packages.some((delivery) => delivery.id === order.id)) continue;
        const status = statuses[order.status] || "CANCELLED";
        state.packages.push({
          id: order.id,
          legacyRecord: order,
          customerId: order.customerId || "customer-1",
          requestId: order.requestId || `legacy-${order.id}`,
          riderId: order.driverId || null,
          status,
          returnStatus: "NONE",
          pickup: { label: order.pickup },
          destination: { label: order.destination },
          package: {
            description: order.description || "Legacy package",
            category: "other",
            size: order.serviceDetails?.packageSize || "small",
            recipientName: order.serviceDetails?.receiverName || "Not recorded",
            recipientPhone: order.serviceDetails?.receiverPhone || "",
            instructions: order.instructions || "",
          },
          estimatedFee: order.total,
          finalFee: status === "DELIVERED" ? order.total : null,
          paymentMethod: "legacy",
          paymentStatus: "UNRECORDED",
          cashPayer: null,
          commissionRate: 0,
          fleetType: "independent",
          route: null,
          approach: null,
          timestamps: [
            "RIDER_ASSIGNED",
            "RIDER_ARRIVED",
            "IN_TRANSIT",
            "DELIVERED",
          ].includes(status)
            ? { RIDER_ASSIGNED: order.createdAt }
            : {},
          events: order.events || [],
          disputes: [],
          excludedRiderIds: [],
          offerExpiresAt: null,
          deliveryCode: null,
          photos: [],
          createdAt: order.createdAt,
          updatedAt: order.createdAt,
        });
      }
      this.store.database
        .prepare("INSERT INTO ride_migrations VALUES ('legacy-packages-v1')")
        .run();
    });
  }

  zone(settings, point) {
    return zoneAt(settings.zones, point);
  }

  eligible(
    state,
    pickup,
    details,
    excluded = [],
    currentId = null,
    destination = pickup,
  ) {
    return new DriverGeoIndex(this.deliveryState().drivers)
      .near(pickup)
      .filter((rider) => {
        const profile = rider.deliveryProfile || {};
        const allowedZones = profile.zoneIds || [];
        const pickupZone = this.zone(state.packageSettings, pickup);
        const destinationZone = this.zone(state.packageSettings, destination);
        return (
          ["delivery", "both"].includes(rider.role) &&
          (!this.finance || this.finance.canReceive(rider, "package")) &&
          (!rider.userId ||
            rider.userId !==
              state.packages.find((delivery) => delivery.id === currentId)?.customerId) &&
          profile.enabled !== false &&
          (profile.sizes || ["small", "medium"]).includes(details.size) &&
          details.weightKg <= (profile.maxWeightKg || 20) &&
          (!allowedZones.length ||
            (allowedZones.includes(pickupZone?.id) &&
              allowedZones.includes(destinationZone?.id))) &&
          !excluded.includes(rider.id) &&
          !state.packages.some(
            (delivery) =>
              delivery.id !== currentId &&
              delivery.riderId === rider.id &&
              !packageClosed(delivery),
          ) &&
          !state.rides.some(
            (ride) =>
              ride.driverId === rider.id &&
              !["TRIP_COMPLETED", "CANCELLED"].includes(ride.status),
          ) &&
          !this.deliveryState().orders.some(
            (order) =>
              order.driverId === rider.id &&
              !["completed", "cancelled"].includes(order.status),
          )
        );
      });
  }

  async ranked(
    state,
    pickup,
    details,
    excluded = [],
    currentId = null,
    destination = pickup,
  ) {
    const results = await Promise.allSettled(
      this.eligible(state, pickup, details, excluded, currentId, destination)
        .slice(0, 8)
        .map(async (rider) => ({
          rider,
          route: await this.route(rider.location, pickup, { allowZeroDistance: true }),
        })),
    );
    return results
      .filter((result) => result.status === "fulfilled")
      .map((result) => result.value)
      .sort((a, b) => {
        const preference =
          state.packageSettings.prioritizeCompany ||
          a.rider.fleetProfile?.prioritizeDelivery ||
          b.rider.fleetProfile?.prioritizeDelivery
            ? Number(b.rider.deliveryProfile?.fleetType === "company") -
              Number(a.rider.deliveryProfile?.fleetType === "company")
            : 0;
        return preference || a.route.durationSeconds - b.route.durationSeconds;
      });
  }

  discovery(payload) {
    const pickup = coordinates(payload.pickup);
    const destination = payload.destination ? coordinates(payload.destination) : pickup;
    const size = payload.size || "small";
    const weightKg = Number(payload.weightKg || 1);
    if (
      !["small", "medium", "large"].includes(size) ||
      !Number.isFinite(weightKg) ||
      weightKg < 0.1 ||
      weightKg > 100
    )
      throw new Error("Invalid package size or weight");
    return this.eligible(
      this.store.read(),
      pickup,
      { size, weightKg },
      [],
      null,
      destination,
    ).map((rider) => ({
      sourceId: rider.id,
      latitude: Math.round(rider.location.latitude * 1000) / 1000,
      longitude: Math.round(rider.location.longitude * 1000) / 1000,
      heading: rider.location.heading || 0,
      updatedAt: rider.location.updatedAt,
      vehicleKind: "motorcycle",
    }));
  }

  validatePhoto(user, id, purpose = "package", deliveryId = null) {
    if (!id) return null;
    const photo = this.store.database
      .prepare("SELECT owner_id, delivery_id, purpose FROM package_photos WHERE id=?")
      .get(id);
    if (
      !photo ||
      photo.purpose !== purpose ||
      (deliveryId
        ? photo.delivery_id !== deliveryId
        : photo.owner_id !== user.id || photo.delivery_id !== null)
    )
      throw new Error("Package photo is unavailable or belongs to another booking");
    return id;
  }

  async quote(user, payload) {
    if (user.role !== "customer") throw new Error("Customer account required");
    const state = this.store.read();
    const settings = state.packageSettings;
    const pickup = {
      ...coordinates(payload.pickup),
      label: requiredText(payload.pickup.label, "Pickup"),
      directions: payload.pickup.directions
        ? requiredText(payload.pickup.directions, "Pickup directions")
        : "",
    };
    const destination = {
      ...coordinates(payload.destination),
      label: requiredText(payload.destination.label, "Destination"),
      directions: payload.destination.directions
        ? requiredText(payload.destination.directions, "Destination directions")
        : "",
    };
    if (
      !pointInServiceArea(settings.zones, pickup) ||
      !pointInServiceArea(settings.zones, destination)
    )
      throw new Error("Pickup or destination is outside the package service area");
    const details = validatePackage(settings, payload.package || {});
    this.validatePhoto(user, details.photoId);
    const route = await this.route(pickup, destination);
    const breakdown = {
      base: settings.base,
      roadDistance: Math.round((route.distanceMetres / 1000) * settings.perKm),
      sizeSurcharge: settings.sizeSurcharges[details.size],
      weightSurcharge: Math.round(
        Math.max(0, details.weightKg - settings.includedWeightKg) * settings.perExtraKg,
      ),
      serviceFee: settings.serviceFee,
      zoneAdjustment: this.zone(settings, pickup)?.adjustment || 0,
    };
    breakdown.minimumAdjustment = Math.max(
      0,
      (settings.minimumFee || 0) -
        Object.values(breakdown).reduce((sum, amount) => sum + amount, 0),
    );
    const candidates = await this.ranked(state, pickup, details, [], null, destination);
    const quote = {
      id: randomUUID(),
      customerId: user.id,
      pickup,
      destination,
      package: details,
      route,
      breakdown,
      total: Math.round(
        Object.values(breakdown).reduce((sum, amount) => sum + amount, 0),
      ),
      expiresAt: Date.now() + 120000,
      settingsVersion: JSON.stringify(settings),
      pickupEtaSeconds: candidates[0]?.route.durationSeconds || null,
      nearbyCount: candidates.length,
    };
    this.finance?.packageQuote(quote);
    for (const [id, saved] of this.quotes)
      if (saved.expiresAt < Date.now()) this.quotes.delete(id);
    this.quotes.set(quote.id, quote);
    const { settingsVersion, ...visible } = quote;
    return visible;
  }

  offer(delivery, candidate, actor) {
    delivery.riderId = candidate.rider.id;
    delivery.compensationPolicy = compensationSnapshot(
      candidate.rider,
      delivery.commissionRate,
    );
    delivery.approach = candidate.route;
    delivery.fleetType = candidate.rider.deliveryProfile?.fleetType || "independent";
    delivery.commissionRate =
      delivery.fleetType === "company"
        ? 0
        : (candidate.rider.fleetProfile?.commissionRate ??
          this.store.read().packageSettings.independentCommission);
    delivery.offerExpiresAt = Date.now() + 30000;
    record(delivery, actor, "RIDER_OFFERED", { riderId: delivery.riderId });
  }

  async create(user, payload, sessionValid = () => true) {
    if (user.role !== "customer") throw new Error("Customer account required");
    const requestId = requiredText(payload.requestId, "Booking request ID", 100);
    const deferred = Boolean(this.paymentWorkflow) && !payload.paymentIntentId;
    if (
      !deferred &&
      this.finance?.active() &&
      !payload.paymentIntentId &&
      payload.paymentMethod !== "cash"
    )
      throw new Error(
        "Complete verified wallet or direct checkout before requesting delivery",
      );
    const previous = this.store
      .read()
      .packages.find(
        (delivery) => delivery.customerId === user.id && delivery.requestId === requestId,
      );
    if (previous) return this.visible(previous, user);
    if (
      !deferred &&
      (payload.requiresPayment || this.payments?.config.walletFirst) &&
      !payload.paymentIntentId
    )
      throw Object.assign(new Error("Complete verified checkout before booking"), {
        status: 402,
      });
    const payment = this.payments?.authorize(user, payload, "package");
    const quote = payment?.quoteSnapshot || this.quotes.get(payload.quoteId);
    if (
      !deferred &&
      quote?.financeSnapshot &&
      payload.paymentMethod === "cash" &&
      !quote.financeSnapshot.cashEnabled
    )
      throw new Error("Cash is disabled. Choose verified wallet or direct checkout");
    if (
      !quote ||
      quote.customerId !== user.id ||
      (!payment && quote.expiresAt <= Date.now())
    )
      throw new Error("Package quote expired. Preview the route and fee again.");
    if (!deferred && !["cash", "wallet"].includes(payload.paymentMethod) && !payment)
      throw new Error("Choose Wallet or Cash on delivery");
    if (
      !deferred &&
      payload.paymentMethod === "cash" &&
      !["recipient", "customer"].includes(payload.cashPayer)
    )
      throw new Error("Choose who pays the rider");
    const ranked = await this.ranked(
      this.store.read(),
      quote.pickup,
      quote.package,
      [],
      null,
      quote.destination,
    );
    const saved = await this.commit((state) => {
      if (!sessionValid()) throw new Error("Session expired");
      if (!payment && quote.expiresAt <= Date.now())
        throw new Error("Package quote expired. Preview the route and fee again.");
      const retry = state.packages.find(
        (delivery) => delivery.customerId === user.id && delivery.requestId === requestId,
      );
      if (retry) return retry;
      if (!payment && quote.settingsVersion !== JSON.stringify(state.packageSettings))
        throw new Error("Package rates or restrictions changed. Request a new quote.");
      if (
        !deferred &&
        payload.paymentMethod === "cash" &&
        !state.packageSettings.cashEnabled
      )
        throw new Error("Cash payment is disabled for package delivery");
      if (
        !deferred &&
        !payment &&
        payload.paymentMethod === "wallet" &&
        walletBalance(state, user.id) < quote.total
      )
        throw new Error("Insufficient wallet balance");
      this.validatePhoto(user, quote.package.photoId);
      const delivery = {
        id: randomUUID(),
        requestId,
        customerId: user.id,
        riderId: null,
        status: "REQUESTED",
        returnStatus: "NONE",
        pickup: quote.pickup,
        destination: quote.destination,
        package: quote.package,
        route: quote.route,
        approach: null,
        breakdown: quote.breakdown,
        estimatedFee: quote.total,
        financeSnapshot: quote.financeSnapshot,
        finalFee: null,
        paymentEnvironment: financialEnvironment(),
        paymentWorkflowVersion: deferred ? 3 : undefined,
        paymentMethod: deferred ? "deferred" : payload.paymentMethod,
        cashPayer:
          !deferred && payload.paymentMethod === "cash" ? payload.cashPayer : null,
        paymentStatus: deferred
          ? "NOT_DUE"
          : payload.paymentMethod === "wallet"
            ? "HELD"
            : "CASH_DUE_ON_DELIVERY",
        commissionRate: state.packageSettings.independentCommission,
        fleetType: "independent",
        deliveryCode: String(randomInt(100000, 1000000)),
        codeAttempts: 0,
        codeLockedUntil: 0,
        excludedRiderIds: [],
        offerExpiresAt: null,
        timestamps: {},
        events: [],
        photos: quote.package.photoId
          ? [{ id: quote.package.photoId, purpose: "package" }]
          : [],
        disputes: [],
        createdAt: stamp(),
        updatedAt: stamp(),
      };
      transition(delivery, "REQUESTED", user);
      transition(delivery, "SEARCHING_RIDER", user);
      state.packages.push(delivery);
      if (quote.package.photoId)
        (state.photoLinks ||= []).push({
          id: quote.package.photoId,
          deliveryId: delivery.id,
          ownerId: user.id,
        });
      if (payment)
        this.payments.bind(
          this.payments.authorize(user, payload, "package"),
          delivery,
          "package",
        );
      if (!deferred && !payment && payload.paymentMethod === "wallet")
        postLedger(state, `package:${delivery.id}:hold`, {
          kind: "wallet_hold",
          customerId: user.id,
          packageId: delivery.id,
          amount: delivery.estimatedFee,
        });
      const next = ranked.find((candidate) =>
        this.eligible(
          state,
          delivery.pickup,
          delivery.package,
          [],
          delivery.id,
          delivery.destination,
        ).some((rider) => rider.id === candidate.rider.id),
      );
      if (next) this.offer(delivery, next, user);
      return delivery;
    });
    return this.visible(saved, user);
  }

  async reconcile() {
    for (const saved of this.store
      .read()
      .packages.filter(
        (delivery) =>
          delivery.status === "SEARCHING_RIDER" &&
          Number.isFinite(delivery.pickup.latitude),
      )) {
      const rider = this.deliveryState().drivers.find(
        (rider) => rider.id === saved.riderId,
      );
      if (
        saved.riderId &&
        saved.offerExpiresAt > Date.now() &&
        rider?.online &&
        rider.approved &&
        !rider.suspended &&
        rider.location &&
        !rider.location.demo &&
        Date.now() - rider.location.updatedAt <= 120000
      )
        continue;
      const excluded = [
        ...new Set([
          ...saved.excludedRiderIds,
          ...(saved.riderId ? [saved.riderId] : []),
        ]),
      ];
      const candidates = await this.ranked(
        this.store.read(),
        saved.pickup,
        saved.package,
        excluded,
        saved.id,
        saved.destination,
      );
      await this.commit((state) => {
        const delivery = state.packages.find((delivery) => delivery.id === saved.id);
        if (
          delivery.status !== "SEARCHING_RIDER" ||
          delivery.riderId !== saved.riderId ||
          delivery.offerExpiresAt !== saved.offerExpiresAt
        )
          return;
        delivery.excludedRiderIds = excluded;
        delivery.riderId = null;
        delivery.offerExpiresAt = null;
        const next = candidates.find((candidate) =>
          this.eligible(
            state,
            delivery.pickup,
            delivery.package,
            excluded,
            delivery.id,
            delivery.destination,
          ).some((rider) => rider.id === candidate.rider.id),
        );
        if (next) this.offer(delivery, next, { id: "package-dispatch" });
      });
    }
  }

  releaseHold(state, delivery) {
    if (delivery.paymentMethod === "wallet")
      postLedger(state, `package:${delivery.id}:release`, {
        kind: "wallet_release",
        customerId: delivery.customerId,
        packageId: delivery.id,
        amount: delivery.estimatedFee,
      });
  }

  settleDelivery(state, delivery, user, proof) {
    delivery.finalFee = delivery.estimatedFee;
    delivery.proof = { ...proof, at: stamp(), actor: user.id };
    transition(delivery, "DELIVERED", user);
    postOperationalAccruals(state, delivery, "package");
    if (delivery.paymentId) {
      delivery.prepaidPayable = this.payments.settle(state, delivery, delivery.finalFee);
      if (delivery.prepaidPayable) this.earnings(state, delivery);
    } else if (delivery.paymentMethod === "wallet") {
      this.releaseHold(state, delivery);
      postLedger(state, `package:${delivery.id}:capture`, {
        kind: "wallet_capture",
        packageId: delivery.id,
        customerId: delivery.customerId,
        amount: delivery.finalFee,
      });
      this.earnings(state, delivery);
      delivery.paymentStatus = "PAID";
    } else {
      delivery.paymentStatus = "CASH_DUE";
      postLedger(state, `package:${delivery.id}:cash-due`, {
        kind: "cash_due",
        packageId: delivery.id,
        driverId: delivery.riderId,
        amount: delivery.finalFee,
      });
    }
  }

  earnings(state, delivery) {
    if (delivery.financeSnapshot) return;
    if (delivery.fleetType === "company") {
      postLedger(state, `package:${delivery.id}:fleet-revenue`, {
        kind: "company_delivery_revenue",
        packageId: delivery.id,
        driverId: delivery.riderId,
        amount: delivery.finalFee,
      });
      const compensation = partnerEarning(
        delivery.compensationPolicy,
        delivery.finalFee,
        delivery.commissionRate,
      );
      if (compensation > 0)
        postLedger(state, `package:${delivery.id}:company-earning`, {
          kind: "driver_earning",
          packageId: delivery.id,
          driverId: delivery.riderId,
          amount: compensation,
        });
      return;
    }
    postLedger(state, `package:${delivery.id}:earning`, {
      kind: "driver_earning",
      payable:
        delivery.paymentMethod === "wallet" ||
        (Boolean(delivery.paymentId) && delivery.prepaidPayable !== false),
      packageId: delivery.id,
      driverId: delivery.riderId,
      amount: delivery.finalFee - Math.round(delivery.finalFee * delivery.commissionRate),
    });
    postLedger(state, `package:${delivery.id}:commission`, {
      kind:
        delivery.paymentMethod === "cash"
          ? "commission_receivable"
          : "platform_commission",
      packageId: delivery.id,
      driverId: delivery.riderId,
      amount: Math.round(delivery.finalFee * delivery.commissionRate),
    });
  }

  async action(user, payload, sessionValid = () => true) {
    const original = this.store
      .read()
      .packages.find((delivery) => delivery.id === payload.id);
    if (!original) throw new Error("Package delivery not found");
    let assignment;
    if (payload.action === "assign") {
      if (user.role !== "admin") throw new Error("Admin access required");
      assignment = (
        await this.ranked(
          this.store.read(),
          original.pickup,
          original.package,
          [],
          original.id,
          original.destination,
        )
      ).find((candidate) => candidate.rider.id === payload.riderId);
      if (!assignment)
        throw new Error(
          "Rider is unavailable, unsuitable or has no driving route to pickup",
        );
    }
    const result = await this.commit((state) => {
      if (!sessionValid()) throw new Error("Session expired");
      const delivery = state.packages.find((delivery) => delivery.id === payload.id);
      const isCustomer = user.role === "customer" && user.id === delivery.customerId;
      const isRider = user.role === "partner" && user.driverId === delivery.riderId;
      const isAdmin = user.role === "admin";
      if (!isCustomer && !isRider && !isAdmin)
        throw new Error("You cannot access this package delivery");
      if (
        delivery.paymentMethod === "legacy" &&
        !["cancel", "dispute", "resolve-dispute"].includes(payload.action)
      )
        throw new Error(
          "Legacy delivery has no confirmed map route or payment. Cancel and create a mapped delivery, or contact support.",
        );
      const rider = this.deliveryState().drivers.find(
        (rider) => rider.id === delivery.riderId,
      );
      const near = (point) =>
        rider?.approved &&
        !rider.suspended &&
        rider.online &&
        rider.location &&
        !rider.location.demo &&
        Date.now() - rider.location.updatedAt <= 120000 &&
        distanceMetres(rider.location, point) <= 200;
      switch (payload.action) {
        case "accept":
          if (
            !isRider ||
            delivery.status !== "SEARCHING_RIDER" ||
            delivery.offerExpiresAt <= Date.now() ||
            !this.eligible(
              state,
              delivery.pickup,
              delivery.package,
              [],
              delivery.id,
              delivery.destination,
            ).some((candidate) => candidate.id === user.driverId)
          )
            throw new Error("This package offer is no longer available");
          transition(delivery, "RIDER_ASSIGNED", user);
          delivery.offerExpiresAt = null;
          break;
        case "decline":
          if (!isRider || delivery.status !== "SEARCHING_RIDER")
            throw new Error("Only pending offers can be declined");
          delivery.excludedRiderIds.push(delivery.riderId);
          delivery.riderId = null;
          delivery.offerExpiresAt = null;
          record(delivery, user, "OFFER_DECLINED");
          break;
        case "approach":
          if (!isRider || delivery.status !== "RIDER_ASSIGNED")
            throw new Error("Accept the package request first");
          transition(delivery, "RIDER_ARRIVING", user);
          break;
        case "arrive-pickup":
          if (
            !isRider ||
            !["RIDER_ASSIGNED", "RIDER_ARRIVING"].includes(delivery.status) ||
            !near(delivery.pickup)
          )
            throw new Error(
              "Share fresh GPS within 200 metres of pickup before confirming arrival",
            );
          if (!this.paymentWorkflow?.arrive(delivery, "package", user, rider))
            transition(delivery, "RIDER_ARRIVED", user);
          break;
        case "collect":
          if (delivery.paymentWorkflowVersion === 3 && !delivery.paymentSecured)
            throw new Error("Waiting for customer payment");
          if (!isRider || delivery.status !== "RIDER_ARRIVED" || !near(delivery.pickup))
            throw new Error("Confirm arrival at pickup before collecting the package");
          if (payload.photoId) {
            this.validatePhoto(user, payload.photoId, "pickup", delivery.id);
            delivery.photos.push({ id: payload.photoId, purpose: "pickup" });
          }
          transition(delivery, "PACKAGE_PICKED_UP", user);
          break;
        case "start-transit":
          if (!isRider || delivery.status !== "PACKAGE_PICKED_UP")
            throw new Error("Collect the package before starting delivery");
          transition(delivery, "IN_TRANSIT", user);
          break;
        case "arrive-destination":
          if (!isRider || delivery.status !== "IN_TRANSIT" || !near(delivery.destination))
            throw new Error(
              "Share fresh GPS within 200 metres of the delivery destination",
            );
          transition(delivery, "ARRIVED_AT_DESTINATION", user);
          break;
        case "deliver":
          if (isRider && delivery.status === "DELIVERED") break;
          if (
            !isRider ||
            delivery.status !== "ARRIVED_AT_DESTINATION" ||
            !near(delivery.destination)
          )
            throw new Error(
              "Only the assigned rider at the destination can confirm delivery",
            );
          if (delivery.codeLockedUntil > Date.now())
            throw new Error("Too many incorrect recipient codes. Wait one minute.");
          if (!safeCode(payload.code, delivery.deliveryCode)) {
            delivery.codeAttempts += 1;
            if (delivery.codeAttempts >= 5) {
              delivery.codeLockedUntil = Date.now() + 60000;
              delivery.codeAttempts = 0;
            }
            record(delivery, user, "RECIPIENT_CODE_REJECTED");
            return { error: "Recipient confirmation code is incorrect" };
          }
          this.settleDelivery(state, delivery, user, { method: "recipient_code" });
          break;
        case "submit-proof":
          if (
            !isRider ||
            delivery.status !== "ARRIVED_AT_DESTINATION" ||
            !near(delivery.destination)
          )
            throw new Error(
              "Alternative delivery proof must be submitted at the destination",
            );
          if (!payload.photoId) throw new Error("Delivery proof photo is required");
          this.validatePhoto(user, payload.photoId, "proof", delivery.id);
          delivery.pendingProof = {
            photoId: payload.photoId,
            note: requiredText(
              payload.reason,
              "Recipient acknowledgement and proof notes",
            ),
            submittedBy: user.id,
            at: stamp(),
          };
          record(delivery, user, "DELIVERY_PROOF_SUBMITTED");
          break;
        case "approve-proof":
          if (
            !isAdmin ||
            delivery.status !== "ARRIVED_AT_DESTINATION" ||
            !delivery.pendingProof
          )
            throw new Error("Admin can approve only a submitted delivery proof");
          this.settleDelivery(state, delivery, user, {
            method: "admin_approved_photo",
            ...delivery.pendingProof,
            approvalNote: requiredText(payload.reason, "Proof approval reason"),
          });
          delivery.photos.push({ id: delivery.pendingProof.photoId, purpose: "proof" });
          delete delivery.pendingProof;
          break;
        case "cash-collected":
          if (
            !isRider ||
            delivery.status !== "DELIVERED" ||
            delivery.paymentMethod !== "cash"
          )
            throw new Error(
              "Cash collection is confirmed separately after successful delivery",
            );
          postLedger(state, `package:${delivery.id}:cash`, {
            kind: "cash_collected",
            packageId: delivery.id,
            driverId: delivery.riderId,
            amount: delivery.finalFee,
            payer: delivery.cashPayer,
          });
          this.earnings(state, delivery);
          if (delivery.fleetType === "company" && !delivery.financeSnapshot)
            postLedger(state, `package:${delivery.id}:fleet-cash`, {
              kind: "company_cash_receivable",
              packageId: delivery.id,
              driverId: delivery.riderId,
              amount: delivery.finalFee,
            });
          delivery.paymentStatus = "CASH_COLLECTED";
          record(delivery, user, "CASH_COLLECTED");
          break;
        case "reconcile-cash":
          if (!isAdmin || delivery.paymentStatus !== "CASH_COLLECTED")
            throw new Error("Only admin can reconcile collected cash");
          postLedger(state, `package:${delivery.id}:settlement`, {
            kind:
              delivery.fleetType === "company"
                ? "company_cash_settled"
                : "commission_settled",
            packageId: delivery.id,
            driverId: delivery.riderId,
            amount:
              delivery.fleetType === "company"
                ? delivery.finalFee
                : Math.round(delivery.finalFee * delivery.commissionRate),
            actor: user.id,
            reference: requiredText(payload.reason, "Settlement reference"),
          });
          record(delivery, user, "CASH_RECONCILED");
          break;
        case "cancel":
          if (
            !(isCustomer || isAdmin) ||
            packagePickedUp(delivery) ||
            packageClosed(delivery)
          )
            throw new Error(
              "Packages can be cancelled only before collection; use the failure/return flow afterwards",
            );
          transition(delivery, "CANCELLED", user, {
            reason: requiredText(
              payload.reason || "Cancelled before collection",
              "Cancellation reason",
            ),
          });
          delivery.offerExpiresAt = null;
          this.releaseHold(state, delivery);
          delivery.paymentStatus = "CANCELLED";
          if (delivery.paymentId) this.payments.settle(state, delivery, 0);
          break;
        case "fail":
          if (
            !(isRider || isAdmin) ||
            packageClosed(delivery) ||
            delivery.status === "FAILED_DELIVERY"
          )
            throw new Error(
              "Only the assigned rider or admin can report a delivery failure",
            );
          delivery.failure = {
            reason: requiredText(payload.reason, "Failed delivery reason"),
            at: stamp(),
            actor: user.id,
          };
          delivery.returnStatus = packagePickedUp(delivery) ? "REQUIRED" : "NONE";
          transition(delivery, "FAILED_DELIVERY", user, delivery.failure);
          delivery.offerExpiresAt = null;
          this.releaseHold(state, delivery);
          delivery.paymentStatus = "RELEASED_NO_CHARGE";
          if (delivery.paymentId) this.payments.settle(state, delivery, 0);
          break;
        case "start-return":
          if (
            !isRider ||
            delivery.status !== "FAILED_DELIVERY" ||
            delivery.returnStatus !== "REQUIRED"
          )
            throw new Error(
              "A failed collected package is required before starting a return",
            );
          delivery.returnStatus = "IN_TRANSIT";
          record(delivery, user, "RETURN_STARTED");
          break;
        case "confirm-return":
          if (
            !isCustomer ||
            delivery.status !== "FAILED_DELIVERY" ||
            !["REQUIRED", "IN_TRANSIT"].includes(delivery.returnStatus)
          )
            throw new Error("The sender must confirm receiving a returned package");
          delivery.returnStatus = "RETURNED";
          record(delivery, user, "RETURN_RECEIVED_BY_SENDER");
          break;
        case "resolve-return":
          if (
            !isAdmin ||
            delivery.status !== "FAILED_DELIVERY" ||
            !["REQUIRED", "IN_TRANSIT"].includes(delivery.returnStatus)
          )
            throw new Error("Only admin can resolve an outstanding return");
          delivery.returnStatus = "RESOLVED";
          record(delivery, user, "RETURN_RESOLVED", {
            reason: requiredText(payload.reason, "Return resolution"),
          });
          break;
        case "assign":
          if (
            delivery.paymentWorkflowVersion === 3 &&
            !delivery.paymentSecured &&
            this.payments
              .all()
              .some(
                (row) =>
                  row.payload?.serviceBookingId === delivery.id &&
                  row.paidAt &&
                  !["REFUNDED", "REVERSED"].includes(row.status),
              )
          )
            throw new Error(
              "Recover the verified customer payment before reassigning this delivery",
            );
          if (!isAdmin || packagePickedUp(delivery) || packageClosed(delivery))
            throw new Error("Reassignment is allowed only before package collection");
          if (
            !this.eligible(
              state,
              delivery.pickup,
              delivery.package,
              [],
              delivery.id,
              delivery.destination,
            ).some((rider) => rider.id === assignment.rider.id)
          )
            throw new Error("Rider became unavailable");
          record(delivery, user, "ADMIN_REASSIGNED", {
            previousRiderId: delivery.riderId,
          });
          delivery.timestamps = {
            REQUESTED: delivery.timestamps.REQUESTED,
            SEARCHING_RIDER: stamp(),
          };
          if (delivery.paymentWorkflowVersion === 3 && !delivery.paymentSecured) {
            delivery.paymentEligible = false;
            delivery.paymentArrivalVerified = null;
            delivery.paymentStatus = "NOT_DUE";
          }
          transition(delivery, "SEARCHING_RIDER", user);
          this.offer(delivery, assignment, user);
          break;
        case "dispute":
          delivery.disputes.push({
            id: randomUUID(),
            reason: requiredText(payload.reason, "Complaint details"),
            status: "OPEN",
            by: user.id,
            at: stamp(),
          });
          record(delivery, user, "DISPUTE_OPENED");
          break;
        case "resolve-dispute": {
          if (!isAdmin) throw new Error("Admin access required");
          const dispute = delivery.disputes.find(
            (dispute) => dispute.id === payload.disputeId && dispute.status === "OPEN",
          );
          if (!dispute) throw new Error("Open complaint not found");
          Object.assign(dispute, {
            status: "RESOLVED",
            resolution: requiredText(payload.reason, "Complaint resolution"),
            resolvedBy: user.id,
            resolvedAt: stamp(),
          });
          record(delivery, user, "DISPUTE_RESOLVED");
          break;
        }
        default:
          throw new Error("Unknown package action");
      }
      return delivery;
    });
    if (result.error) throw new Error(result.error);
    return this.visible(result, user);
  }

  visible(delivery, user) {
    const output = structuredClone(delivery);
    if (user.role === "partner" && canPackageCommunicate(delivery, user))
      output.customer = this.customerProfile?.(delivery.customerId) || undefined;
    if (user.role === "partner")
      output.estimatedPartnerEarning = partnerEarning(
        delivery.compensationPolicy,
        delivery.estimatedFee,
        delivery.commissionRate,
      );
    if (user.role === "partner" && delivery.financeSnapshot)
      output.estimatedPartnerEarning =
        delivery.compensationPolicy?.category === "COMPANY_FLEET"
          ? this.finance.companyEarningKobo(
              delivery.compensationPolicy,
              delivery.financeSnapshot.partnerKobo,
            ) / 100
          : delivery.financeSnapshot.partnerKobo / 100;
    if (user.role === "customer") delete output.compensationPolicy;
    delete output.excludedRiderIds;
    delete output.codeAttempts;
    delete output.codeLockedUntil;
    if (user.role !== "customer") {
      delete output.deliveryCode;
      delete output.legacyRecord;
    }
    if (user.role === "customer") {
      delete output.legacyRecord;
      output.events = output.events.map(
        ({ riderId, previousRiderId, ...event }) => event,
      );
    }
    if (user.role === "customer" && !packageAccepted(delivery)) {
      output.riderId = null;
      delete output.approach;
    }
    if (user.role === "partner" && !packageAccepted(delivery))
      delete output.package.recipientPhone;
    const rider = this.deliveryState().drivers.find(
      (rider) => rider.id === delivery.riderId,
    );
    if (rider && packageAccepted(delivery) && !packageClosed(delivery))
      output.rider = {
        id: rider.id,
        name: rider.name,
        profilePhoto:
          typeof rider.profilePhoto === "string" && rider.profilePhoto.startsWith("/api/")
            ? rider.profilePhoto
            : null,
        vehicle: rider.vehicle,
        registration: rider.registration || rider.vehicle?.split("·")[1]?.trim() || null,
        color: rider.color || null,
        rating: rider.rating,
        fleetType: delivery.fleetType,
        vehicleKind: "motorcycle",
        location: rider.location?.demo ? null : rider.location,
      };
    return output;
  }

  view(user) {
    const state = this.store.read();
    const deliveries = state.packages.filter(
      (delivery) =>
        user.role === "admin" ||
        delivery.customerId === user.id ||
        (user.role === "partner" && delivery.riderId === user.driverId),
    );
    const permitted = new Set(
      deliveries
        .filter((delivery) => canPackageCommunicate(delivery, user))
        .map((delivery) => delivery.id),
    );
    return {
      serverTime: Date.now(),
      deliveries: deliveries
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((delivery) => this.visible(delivery, user)),
      messages: state.packageMessages.filter((message) =>
        permitted.has(message.deliveryId),
      ),
      settings: state.packageSettings,
      walletBalance:
        user.role === "customer"
          ? this.finance?.active()
            ? this.finance.ledger.balance("CUSTOMER_WALLET", user.id) / 100
            : walletBalance(state, user.id)
          : null,
      ledger: state.ledger.filter(
        (entry) =>
          entry.packageId &&
          (user.role === "admin" ||
            entry.customerId === user.id ||
            (user.role === "partner" && entry.driverId === user.driverId)),
      ),
      riders:
        user.role === "admin"
          ? this.deliveryState()
              .drivers.filter((rider) => ["delivery", "both"].includes(rider.role))
              .map(
                ({
                  id,
                  name,
                  vehicle,
                  location,
                  online,
                  approved,
                  suspended,
                  deliveryProfile,
                }) => ({
                  id,
                  name,
                  vehicle,
                  location: location?.demo ? null : location,
                  online,
                  approved,
                  suspended,
                  deliveryProfile: deliveryProfile || {
                    enabled: true,
                    fleetType: "independent",
                    maxWeightKg: 20,
                    sizes: ["small", "medium"],
                    zoneIds: [],
                  },
                }),
              )
          : [],
    };
  }

  message(user, payload) {
    return this.store.transaction((state) => {
      const delivery = state.packages.find(
        (delivery) => delivery.id === payload.deliveryId,
      );
      if (!delivery || !canPackageCommunicate(delivery, user))
        throw new Error(
          "Chat is available only to the assigned rider and this package's customer",
        );
      const requestId = requiredText(payload.requestId, "Message request ID", 100);
      const previous = state.packageMessages.find(
        (message) => message.requestId === requestId && message.senderId === user.id,
      );
      if (previous) return previous;
      const message = {
        id: randomUUID(),
        deliveryId: delivery.id,
        senderId: user.id,
        senderRole: user.role,
        requestId,
        body: requiredText(payload.body, "Message"),
        createdAt: stamp(),
      };
      state.packageMessages.push(message);
      return message;
    });
  }

  configure(user, payload) {
    if (user.role !== "admin") throw new Error("Admin access required");
    return this.store.transaction((state) => {
      const settings = state.packageSettings;
      for (const key of [
        "base",
        "minimumFee",
        "perKm",
        "serviceFee",
        "perExtraKg",
        "includedWeightKg",
        "maxWeightKg",
      ])
        if (payload[key] !== undefined) {
          const maximum = key.includes("Weight") ? 100 : 100000;
          if (
            !Number.isFinite(payload[key]) ||
            payload[key] < 0 ||
            payload[key] > maximum ||
            (key === "maxWeightKg" && payload[key] < 0.1)
          )
            throw new Error(`Invalid package rate: ${key}`);
          settings[key] = payload[key];
        }
      if (payload.sizeSurcharges)
        for (const size of ["small", "medium", "large"]) {
          const value = payload.sizeSurcharges[size];
          if (!Number.isFinite(value) || value < 0 || value > 100000)
            throw new Error("Invalid size surcharge");
          settings.sizeSurcharges[size] = value;
        }
      if (payload.independentCommission !== undefined) {
        if (
          !Number.isFinite(payload.independentCommission) ||
          payload.independentCommission < 0 ||
          payload.independentCommission > 0.5
        )
          throw new Error("Commission must be between 0 and 50%");
        settings.independentCommission = payload.independentCommission;
      }
      for (const key of ["cashEnabled", "prioritizeCompany"])
        if (payload[key] !== undefined) {
          if (typeof payload[key] !== "boolean") throw new Error(`Invalid ${key}`);
          settings[key] = payload[key];
        }
      for (const key of ["categories", "prohibitedKeywords"])
        if (payload[key]) {
          if (
            !Array.isArray(payload[key]) ||
            payload[key].length > 50 ||
            payload[key].some(
              (value) => typeof value !== "string" || !value.trim() || value.length > 60,
            ) ||
            (key === "categories" && !payload[key].length)
          )
            throw new Error(`Invalid ${key}`);
          settings[key] = [
            ...new Set(payload[key].map((value) => value.trim().toLowerCase())),
          ];
        }
      if (payload.zones) {
        if (!Array.isArray(payload.zones) || payload.zones.length > 20)
          throw new Error("Use up to 20 package service zones");
        settings.zones = payload.zones.map((zone) => {
          coordinates(zone);
          if (
            !Number.isFinite(zone.radiusMetres) ||
            zone.radiusMetres < 500 ||
            zone.radiusMetres > 200000 ||
            !Number.isFinite(zone.adjustment || 0) ||
            (zone.adjustment || 0) < 0 ||
            (zone.adjustment || 0) > 100000
          )
            throw new Error("Invalid package service zone");
          return {
            ...coordinates(zone),
            id: requiredText(zone.id || zone.name, "Zone ID", 60),
            name: requiredText(zone.name, "Zone name", 60),
            radiusMetres: zone.radiusMetres,
            adjustment: zone.adjustment || 0,
            enabled: zone.enabled !== false,
            restricted: zone.restricted === true,
          };
        });
      }
      settings.updatedBy = user.id;
      settings.updatedAt = stamp();
      return settings;
    });
  }
}
