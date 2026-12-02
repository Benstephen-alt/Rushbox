import { paymentError } from "./payments.js";
import { nairaToKobo } from "./financial-ledger.js";
import { coordinates, distanceMetres } from "./ride-providers.js";

// Versioned on each booking so already-paid legacy jobs retain their contract.
export class ServicePaymentWorkflow {
  constructor({ store, payments, finance, rides, packages, notify = () => {} }) {
    Object.assign(this, { store, payments, finance, rides, packages, notify });
    rides.paymentWorkflow = packages.paymentWorkflow = this;
  }
  booking(state, service, id) {
    if (!["taxi", "package"].includes(service))
      throw paymentError("Unsupported service", 400);
    const booking = (service === "taxi" ? state.rides : state.packages).find(
      (row) => row.id === id,
    );
    if (!booking) throw paymentError("Booking not found", 404);
    return booking;
  }
  operational(state, orders = []) {
    const messages = {
      DRIVER_ASSIGNED: "Driver accepted your ride",
      DRIVER_ARRIVED: "Your driver has arrived at pickup",
      TRIP_STARTED: "Your trip has started",
      RIDER_ASSIGNED: "Rider accepted your package request",
      RIDER_ARRIVING: "Your rider is on the way",
      PACKAGE_PICKED_UP: "Package collected",
      DELIVERED: "Package delivered",
      placed: "Payment confirmed. Errand request submitted",
      accepted: "Rider accepted your errand",
      completed: "Errand completed",
    };
    for (const [booking, service] of [
      ...state.rides
        .filter((row) => row.paymentWorkflowVersion === 3)
        .map((row) => [row, "taxi"]),
      ...state.packages
        .filter((row) => row.paymentWorkflowVersion === 3)
        .map((row) => [row, "package"]),
      ...orders
        .filter(
          (row) =>
            row.type === "errand" &&
            row.paymentId &&
            row.financeSnapshot?.budgetWorkflowVersion === 2,
        )
        .map((row) => [row, "errand"]),
    ]) {
      const events = booking.events || [];
      const cursor = this.finance.get("serviceEventCursors", booking.id);
      for (const event of events.slice(cursor?.count || 0))
        if (messages[event.status])
          this.notify(
            booking.customerId,
            `${service}:${booking.id}:${event.status}:${event.at}`,
            messages[event.status],
            service,
            booking.id,
          );
      if (events.length !== (cursor?.count || 0))
        this.finance.save("serviceEventCursors", {
          id: booking.id,
          count: events.length,
        });
    }
  }
  eligible(user, service, id, state = this.store.read()) {
    const booking = this.booking(state, service, id);
    if (user.role !== "customer" || booking.customerId !== user.id)
      throw paymentError("Booking not found", 404);
    if (
      booking.paymentWorkflowVersion !== 3 ||
      booking.paymentId ||
      !booking.paymentArrivalVerified ||
      booking.status !==
        (service === "taxi"
          ? "ARRIVED_AWAITING_PAYMENT"
          : "ARRIVED_AT_PICKUP_AWAITING_PAYMENT")
    )
      throw paymentError("Payment is not available at this stage of the journey", 409);
    return booking;
  }
  quote(user, service, payload) {
    const booking = this.eligible(user, service, payload.serviceBookingId);
    const amount = service === "taxi" ? booking.finalFare : booking.estimatedFee;
    const totalKobo = nairaToKobo(amount);
    if (!booking.financeSnapshot)
      throw paymentError("Published financial pricing is required for this payment", 409);
    const platformKobo = booking.financeSnapshot.platformKobo;
    const financialSnapshot = {
      ...booking.financeSnapshot,
      totalKobo,
      partnerKobo: totalKobo - platformKobo,
    };
    return {
      amount,
      payload: structuredClone(payload),
      snapshot: null,
      financialSnapshot,
      breakdown: {
        deliveryFee: financialSnapshot.partnerKobo / 100,
        serviceFee: platformKobo / 100,
        total: amount,
      },
    };
  }
  arrive(booking, service, actor, driver, override = null) {
    if (booking.paymentWorkflowVersion !== 3) return false;
    if (service === "package" && booking.paymentId && booking.paymentSecured)
      return false;
    if (
      booking.status ===
      (service === "taxi"
        ? "ARRIVED_AWAITING_PAYMENT"
        : "ARRIVED_AT_PICKUP_AWAITING_PAYMENT")
    )
      return true;
    const expected =
      service === "taxi" ? "TRIP_STARTED" : ["RIDER_ASSIGNED", "RIDER_ARRIVING"];
    if (
      !(Array.isArray(expected)
        ? expected.includes(booking.status)
        : booking.status === expected)
    )
      throw paymentError("This journey is not ready for arrival", 409);
    const point = service === "taxi" ? booking.destination : booking.pickup;
    if (
      !override &&
      (!driver?.approved ||
        driver.suspended ||
        !driver.location ||
        driver.location.demo ||
        (Number.isFinite(driver.location.accuracy) &&
          (driver.location.accuracy < 0 || driver.location.accuracy > 100)) ||
        !Number.isFinite(driver.location.updatedAt) ||
        Date.now() - driver.location.updatedAt > 120000 ||
        driver.location.updatedAt > Date.now() + 10000 ||
        distanceMetres(coordinates(driver.location), coordinates(point)) > 200)
    )
      throw paymentError(
        "Share fresh GPS within 200 metres of the arrival location, or contact support for a location review",
        409,
      );
    booking.paymentArrivalVerified = override
      ? {
          source: "ADMIN_REVIEW",
          actor: actor.id,
          reason: override.reason,
          at: Date.now(),
        }
      : {
          source: "GPS",
          actor: actor.id,
          latitude: driver.location.latitude,
          longitude: driver.location.longitude,
          at: Date.now(),
        };
    if (service === "taxi")
      booking.finalFare = booking.estimatedFare + (booking.waitingFee || 0);
    booking.status =
      service === "taxi"
        ? "ARRIVED_AWAITING_PAYMENT"
        : "ARRIVED_AT_PICKUP_AWAITING_PAYMENT";
    booking.paymentStatus = "AWAITING_PAYMENT";
    booking.paymentEligible = true;
    booking.updatedAt = new Date().toISOString();
    booking.timestamps[booking.status] = booking.updatedAt;
    booking.events.push({
      status: booking.status,
      at: booking.updatedAt,
      actor: actor.id,
    });
    this.notify(
      booking.customerId,
      `${service}:${booking.id}:payment-due`,
      service === "taxi"
        ? "You have arrived. Please complete your trip payment."
        : "Your rider has arrived. Please complete payment before collection.",
      service,
      booking.id,
    );
    return true;
  }
  async confirm(user, checkout, payment) {
    return this.payments.commit((state) => {
      const service = checkout.service;
      const existing = this.booking(state, service, checkout.payload.serviceBookingId);
      if (existing.paymentId === payment.id) return existing;
      const booking = this.eligible(user, service, existing.id, state);
      const quote = this.quote(user, service, checkout.payload);
      if (
        payment.customerId !== user.id ||
        payment.payload.serviceBookingId !== booking.id ||
        payment.service !== service ||
        !payment.paidAt ||
        payment.status !== "PAID" ||
        payment.amountMinor !== nairaToKobo(quote.amount)
      )
        throw paymentError("Verified payment does not match this journey", 409);
      this.payments.bind(payment, booking, service);
      booking.paymentEligible = false;
      booking.paymentSecured = true;
      booking.paymentMethod = payment.choice;
      booking.paymentStatus = service === "taxi" ? "PAID" : "HELD";
      if (service === "taxi") {
        booking.status = "TRIP_COMPLETED";
        booking.timestamps.TRIP_COMPLETED = new Date().toISOString();
        this.payments.settle(state, booking, booking.finalFare);
        this.rides.prepaidEarnings(state, booking);
      } else {
        booking.status = "RIDER_ARRIVED";
        booking.timestamps.RIDER_ARRIVED = new Date().toISOString();
      }
      booking.updatedAt = new Date().toISOString();
      booking.events.push({
        status: booking.status,
        at: new Date().toISOString(),
        actor: user.id,
        event: "PAYMENT_CONFIRMED",
      });
      this.notify(
        booking.customerId,
        `${service}:${booking.id}:paid`,
        "Payment confirmed",
        service,
        booking.id,
      );
      const partnerId = this.finance.partners
        .documents("partner_memberships")
        .find((row) => row.driverId === (booking.driverId || booking.riderId))?.userId;
      if (partnerId)
        this.notify(
          partnerId,
          `${service}:${booking.id}:partner-paid`,
          "Customer payment confirmed",
          service,
          booking.id,
        );
      return booking;
    });
  }
  async exception(
    actor,
    { service, id, reason, destination },
    commit = this.payments.commit,
  ) {
    if (actor.role !== "admin" || typeof reason !== "string" || reason.trim().length < 10)
      throw paymentError(
        "Authorized location review and a documented reason are required",
        403,
      );
    let updatedQuote;
    const before = this.booking(this.store.read(), service, id);
    if (destination) {
      if (service !== "taxi" || before.status !== "TRIP_STARTED")
        throw paymentError("Destination changes require an active taxi trip", 409);
      updatedQuote = await this.rides.quote(
        { id: before.customerId, role: "customer" },
        {
          pickup: before.pickup,
          destination: {
            ...coordinates(destination),
            label: destination.label || "Updated destination",
          },
        },
      );
    }
    return commit((state) => {
      const booking = this.booking(state, service, id);
      if (booking.status !== before.status || booking.paymentId)
        throw paymentError("Journey changed. Review it again", 409);
      if (updatedQuote) {
        const category = updatedQuote.categories.find(
          (row) => row.id === booking.category,
        );
        booking.destination = updatedQuote.destination;
        booking.route = updatedQuote.route;
        booking.estimatedFare = category.total;
        booking.financeSnapshot = category.financeSnapshot;
      }
      const result = this.arrive(booking, service, actor, null, { reason });
      this.finance.ledger.audit(
        actor.id,
        "SERVICE_ARRIVAL_EXCEPTION",
        id,
        {
          status: before.status,
          destination: before.destination,
          estimatedFare: before.estimatedFare,
        },
        { service, status: booking.status, destination: booking.destination },
        reason,
      );
      return result && booking;
    });
  }
  writeOff(actor, body, commit = this.payments.commit) {
    if (actor.role !== "admin" || body.confirmWriteOff !== true)
      throw paymentError(
        "Explicit authorized fare write-off confirmation is required",
        403,
      );
    return commit((state) => {
      const booking = this.booking(state, "taxi", body.id);
      if (
        booking.status !== "ARRIVED_AWAITING_PAYMENT" ||
        booking.paymentId ||
        booking.paymentWorkflowVersion !== 3 ||
        body.amountKobo !== nairaToKobo(booking.finalFare)
      )
        throw paymentError(
          "Review the exact outstanding taxi fare before writing it off",
          409,
        );
      if (
        this.payments
          .all()
          .some(
            (row) =>
              row.payload?.serviceBookingId === booking.id &&
              row.paidAt &&
              !["REFUNDED", "REVERSED"].includes(row.status),
          )
      )
        throw paymentError(
          "A verified payment already exists. Recover it before resolving this fare",
          409,
        );
      this.finance.ledger.audit(
        actor.id,
        "UNPAID_TAXI_WRITTEN_OFF",
        body.id,
        { status: booking.status, amountKobo: body.amountKobo },
        { status: "TRIP_COMPLETED", paymentStatus: "WRITTEN_OFF" },
        body.reason,
      );
      booking.status = "TRIP_COMPLETED";
      booking.paymentStatus = "WRITTEN_OFF";
      booking.paymentEligible = false;
      booking.writtenOffKobo = body.amountKobo;
      booking.updatedAt = new Date().toISOString();
      booking.events.push({
        status: booking.status,
        event: "UNPAID_FARE_WRITTEN_OFF",
        actor: actor.id,
        at: booking.updatedAt,
      });
      this.notify(
        booking.customerId,
        "writeoff:" + booking.id,
        "Support has resolved your outstanding trip fare",
        "taxi",
        booking.id,
      );
      return booking;
    });
  }
}
