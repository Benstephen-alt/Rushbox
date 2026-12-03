import { ErrandBudgets } from "./errand-budgets.js";
import { PaystackTreasury } from "./paystack-treasury.js";
import { RuntimeDocuments } from "./runtime-documents.js";
import { AccountCredentials } from "./account-credentials.js";
import { PasswordRecovery } from "./password-recovery.js";
import { acquireProcessLock, allowedOrigin, applyCors, serialJob } from "./deployment.js";
import { PaystackTransfers } from "./paystack-transfers.js";
import { WalletCheckouts } from "./wallet-checkouts.js";
import { PaymentEngine, paymentConfig, paymentError } from "./payments.js";
import {
  changeCustomerErrand,
  errandRoute,
  errandTracking,
} from "./errand-experience.js";
import { createRideSharing, sharedRidePage } from "./ride-sharing.js";
import { AdminAssets } from "./admin-assets.js";
import { createAdminApi } from "./admin-api.js";
import { MobileSessions } from "./mobile-sessions.js";
import { FinancialLedger } from "./financial-ledger.js";
import { FinancialPricing } from "./financial-pricing.js";
import { FinancialRuntime } from "./financial-runtime.js";
import { FinancialBankAccounts } from "./financial-bank-accounts.js";
import { PhoneVerification } from "./phone-verification.js";
import { googleMapsEnabled } from "./google-maps.js";
import { createOrderCommunications } from "./order-communications.js";
import { deliveryRecommendations } from "./delivery-matching.js";
import { searchPlaces, coordinates } from "./ride-providers.js";
import { PartnerEngine } from "./partners.js";
import { randomBytes, createHash } from "node:crypto";
import { publicError } from "./http-errors.js";
import { clientInfo, trustProxyMode } from "./client-address.js";
import { PackageEngine } from "./package-engine.js";
import { createPackageApi } from "./package-api.js";
import { createErrandVoiceNotes } from "./errand-voice-notes.js";
import { packageClosed } from "./package-rules.js";
import http from "node:http";
import https from "node:https";
import { RideStore } from "./ride-store.js";
import { RideEngine } from "./ride-engine.js";
import { createRideApi } from "./ride-api.js";
import { fileURLToPath } from "node:url";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { initialState, command, candidates } from "./domain.js";
import { quoteFood } from "./food.js";
import { quoteService } from "./services.js";
import { rideOptions, rideCategories, reconcileRides } from "./rides.js";
import {
  createDemoAccounts,
  createAuthentication,
  authorizeAction,
  stateForUser,
  sessionCookie,
  tokenFromRequest,
} from "./auth.js";
process.env.PAYMENTS_MODE ||= "mock";
// A production server must know how HTTPS reaches it: its own certificate, or
// a reverse proxy on this host whose forwarded client address it may trust.
if (
  process.env.NODE_ENV === "production" &&
  !(process.env.TLS_CERT_FILE && process.env.TLS_KEY_FILE) &&
  !trustProxyMode()
)
  throw new Error(
    "Production needs HTTPS: set TLS_CERT_FILE/TLS_KEY_FILE, or RUSHBOX_TRUST_PROXY=loopback or platform behind trusted HTTPS ingress.",
  );
if (
  process.env.NODE_ENV === "production" &&
  trustProxyMode() === "loopback" &&
  process.argv.includes("--lan")
)
  throw new Error("Behind a reverse proxy, do not use --lan; listen on 127.0.0.1 only.");
if (
  process.env.NODE_ENV === "production" &&
  !process.env.RUSHBOX_DATA_DIRECTORY &&
  !process.env.DATABASE_URL
)
  throw new Error("Set persistent RUSHBOX_DATA_DIRECTORY in production");
const dataDirectory = process.env.RUSHBOX_DATA_DIRECTORY
  ? pathToFileURL(resolve(process.env.RUSHBOX_DATA_DIRECTORY) + sep)
  : new URL("../../data/", import.meta.url);
const apiOnly = process.env.RUSHBOX_API_ONLY === "true";
const frontendDirectory = new URL("../../frontend/", import.meta.url);
const stateFile = new URL("state.json", dataDirectory);
async function persistDeliveryState(next) {
  await runtimeDocuments.write("state", next);
}
await mkdir(dataDirectory, { recursive: true });
if (
  process.env.NODE_ENV === "production" ||
  process.env.RUSHBOX_SINGLE_INSTANCE === "true"
)
  acquireProcessLock(fileURLToPath(dataDirectory));
const rideStore = new RideStore(fileURLToPath(new URL("rides.sqlite", dataDirectory)));
const runtimeDocuments = new RuntimeDocuments(rideStore, dataDirectory);
let state;
// Reads the live delivery state lazily, so voice notes always see current errands.
const errandVoiceNotes = createErrandVoiceNotes(
  rideStore.database,
  () => state?.orders || [],
);
try {
  state = await runtimeDocuments.read("state");
} catch (error) {
  if (error.code !== "ENOENT") {
    throw error;
  }
  if (process.env.NODE_ENV === "production" || runtimeDocuments.postgres)
    throw new Error(
      "Restore existing state data before production startup (PostgreSQL: run import:postgres; SQLite: restore state.json)",
    );
  state = initialState();
  if (runtimeDocuments.postgres)
    await runtimeDocuments.write("state", state, { create: true });
}
let queue = Promise.resolve();
function enqueue(operation) {
  const pending = queue.then(operation);
  queue = pending.catch(() => {});
  return pending;
}

const financialLedger = new FinancialLedger(rideStore, {
  environment: process.env.PAYMENTS_MODE,
});
const financialPricing = new FinancialPricing(financialLedger);
const rideEngine = new RideEngine(rideStore, () => state);
const rideSharing = createRideSharing(rideEngine);
rideEngine.commit = (operation) => enqueue(() => rideStore.transaction(operation));
const packageEngine = new PackageEngine(rideStore, () => state);
packageEngine.commit = (operation) => enqueue(() => rideStore.transaction(operation));
let rideApi;
let packageApi;
let orderCommunications;
const payments = new PaymentEngine(rideStore, {
  config: paymentConfig(),
  quote: async (user, service, payload) => {
    if (!payload || typeof payload !== "object" || !payload.requestId)
      throw paymentError("Booking details are required");
    if (["taxi", "package"].includes(service)) {
      const engine = service === "taxi" ? rideEngine : packageEngine;
      if (payload.serviceBookingId) return servicePayments.quote(user, service, payload);
      if (!payload.balanceFor)
        throw paymentError(
          "Payment is available only after verified journey arrival",
          409,
        );
      if (payload.balanceFor) {
        const booking = (
          service === "taxi" ? rideStore.read().rides : rideStore.read().packages
        ).find((item) => item.id === payload.balanceFor && item.customerId === user.id);
        if (
          !booking?.paymentId ||
          booking.paymentEnvironment !== payments.config.mode ||
          !(booking.paymentOutstanding > 0)
        )
          throw paymentError("No outstanding prepaid balance", 409);
        return {
          amount: booking.paymentOutstanding,
          payload: structuredClone(payload),
          snapshot: null,
        };
      }
      const previous = (
        service === "taxi" ? rideStore.read().rides : rideStore.read().packages
      ).find(
        (item) => item.customerId === user.id && item.requestId === payload.requestId,
      );
      if (previous)
        throw paymentError("This booking already exists. Open its receipt.", 409);
      const quote = engine.quotes.get(payload.quoteId);
      if (!quote || quote.customerId !== user.id || quote.expiresAt <= Date.now())
        throw paymentError("Preview a fresh booking quote before paying", 409);
      const amount =
        service === "taxi"
          ? quote.categories.find((item) => item.id === payload.category)?.total
          : quote.total;
      if (!Number.isFinite(amount)) throw paymentError("Select a valid service category");
      return {
        amount,
        breakdown:
          service === "taxi"
            ? quote.categories.find((item) => item.id === payload.category).breakdown
            : {
                subtotal: 0,
                deliveryFee: quote.total - quote.breakdown.serviceFee,
                serviceFee: quote.breakdown.serviceFee,
                total: quote.total,
              },
        payload: structuredClone(payload),
        snapshot: structuredClone(quote),
        financialSnapshot:
          service === "taxi"
            ? quote.categories.find((item) => item.id === payload.category)
                .financeSnapshot
            : quote.financeSnapshot,
      };
    }
    if (service === "errand" && !finance.active())
      throw paymentError(
        "Errand checkout requires published financial pricing and wallet reservations",
        409,
      );
    if (!["food", "errand"].includes(service) || payload.type !== service)
      throw paymentError("Choose a supported service");
    if (finance.active()) {
      const quote = finance.orderQuoteOwned(user, payload);
      if (service === "errand" && quote.snapshot.budgetWorkflowVersion !== 2)
        throw paymentError(
          "Review a current quote including the shopping budget before paying for this errand",
          409,
        );
      return {
        amount:
          (quote.snapshot.totalKobo +
            (quote.snapshot.budgetWorkflowVersion === 2
              ? quote.snapshot.purchaseBudgetKobo
              : 0)) /
          100,
        breakdown: quote.display,
        payload: structuredClone(payload),
        snapshot: structuredClone(quote),
        financialSnapshot: quote.snapshot,
      };
    }
    const probe = command(structuredClone(state), "create", {
      ...payload,
      customerId: user.id,
    });
    if (
      state.orders.some(
        (item) => item.customerId === user.id && item.requestId === payload.requestId,
      )
    )
      throw paymentError("This order already exists", 409);
    return {
      amount: probe.total,
      breakdown: {
        subtotal: probe.subtotal || 0,
        deliveryFee: probe.deliveryFee,
        serviceFee: probe.serviceFee,
        total: probe.total,
        distanceSource: probe.distanceSource || "provisional",
      },
      payload: structuredClone(payload),
      snapshot: null,
    };
  },
});
payments.commit = (operation) => enqueue(() => rideStore.transaction(operation));
rideEngine.payments = payments;
packageEngine.payments = payments;
payments.onBalanceSettled = (financial, booking, service) => {
  if (service === "taxi") rideEngine.prepaidEarnings(financial, booking);
  else {
    booking.prepaidPayable = true;
    packageEngine.earnings(financial, booking);
  }
};
function recoverPaymentOrders(next) {
  for (const row of rideStore.database
    .prepare("SELECT document FROM payment_order_outbox")
    .all()) {
    const order = JSON.parse(row.document);
    const index = next.orders.findIndex((item) => item.id === order.id);
    if (index < 0) next.orders.push(order);
    else if (
      order.financeSnapshot &&
      order.events.length > next.orders[index].events.length
    )
      next.orders[index] = order;
  }
}
recoverPaymentOrders(state);
// Re-apply committed payment orders whose state save failed. This scans the whole
// outbox, so it runs once a minute in the write queue, not on every app refresh.
setInterval(
  () => void enqueue(async () => recoverPaymentOrders(state)).catch(() => {}),
  60000,
).unref();
const partnerAttempts = new Map();
function limitPartnerRequests(user, kind) {
  const key = `${user.id}:${kind}`;
  const now = Date.now();
  for (const [id, bucket] of partnerAttempts)
    if (now - bucket.at > 60000) partnerAttempts.delete(id);
  const bucket = partnerAttempts.get(key) || { at: now, count: 0 };
  if (++bucket.count > (kind === "upload" ? 12 : 60)) {
    const error = new Error(
      "Too many account or partner requests. Try again in a minute.",
    );
    error.status = 429;
    throw error;
  }
  partnerAttempts.set(key, bucket);
}
const partnerBusy = (id) => {
  const current = rideStore.read();
  return (
    current.rides.some(
      (ride) =>
        ride.driverId === id && !["TRIP_COMPLETED", "CANCELLED"].includes(ride.status),
    ) ||
    current.packages.some(
      (delivery) => delivery.riderId === id && !packageClosed(delivery),
    )
  );
};
const accountFile = new URL("accounts.json", dataDirectory);
let accounts;
try {
  accounts = await runtimeDocuments.read("accounts");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  if (process.env.NODE_ENV === "production" || runtimeDocuments.postgres)
    throw new Error(
      "Restore existing accounts before production startup (PostgreSQL: run import:postgres; SQLite: restore accounts.json); demo accounts are forbidden",
    );
  // Never seed a password that is written in source: either use a private
  // configured value or generate one and show it once on this console.
  const configured = process.env.RUSHBOX_DEMO_PASSWORD;
  if (configured !== undefined && configured.length < 12)
    throw new Error("RUSHBOX_DEMO_PASSWORD must be at least 12 characters");
  const demoPassword = configured || randomBytes(12).toString("base64url");
  accounts = createDemoAccounts(demoPassword);
  await runtimeDocuments.write("accounts", accounts, { create: true });
  if (!configured)
    console.log(
      `Created demo accounts (customer 08010000001, admin 08010000002, partner 08010000003) with a generated password: ${demoPassword}\nIt is not stored in plain text; change it with npm run reset-password -- <phone>.`,
    );
}
const accountCredentials = new AccountCredentials(rideStore.database);
accountCredentials.hydrate(accounts);
// The key protects partner documents, bank details and admin MFA secrets in
// rides.sqlite. Production should keep it outside the data folder so one copied
// backup or leaked folder does not expose both the data and its key.
const partnerKeyFile = process.env.RUSHBOX_ENCRYPTION_KEY_FILE
  ? pathToFileURL(resolve(process.env.RUSHBOX_ENCRYPTION_KEY_FILE))
  : new URL("partner-encryption.key", dataDirectory);
if (
  process.env.NODE_ENV === "production" &&
  !process.env.RUSHBOX_ENCRYPTION_KEY_FILE &&
  !process.env.RUSHBOX_ENCRYPTION_KEY_BASE64
)
  throw new Error(
    "Set RUSHBOX_ENCRYPTION_KEY_FILE outside the data folder, or RUSHBOX_ENCRYPTION_KEY_BASE64 with the SAME existing key, in production.",
  );
// Journey presentation exposes only a display name, and only after acceptance.
const customerDisplayProfile = (id) => {
  const account = accounts.find((account) => account.id === id);
  const profile = partnerEngine.profile(id);
  return account
    ? {
        name: profile.name || account.name,
        profileImage: profile.profileImageId
          ? `/api/customer-images/${profile.profileImageId}`
          : null,
      }
    : null;
};
rideEngine.customerProfile = customerDisplayProfile;
packageEngine.customerProfile = customerDisplayProfile;
let partnerKey;
try {
  if (process.env.RUSHBOX_ENCRYPTION_KEY_BASE64) {
    partnerKey = Buffer.from(process.env.RUSHBOX_ENCRYPTION_KEY_BASE64, "base64");
    if (partnerKey.length !== 32)
      throw new Error(
        "RUSHBOX_ENCRYPTION_KEY_BASE64 must encode the existing 32-byte key",
      );
  } else partnerKey = await readFile(partnerKeyFile);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  if (
    rideStore.database.prepare("SELECT COUNT(*) AS count FROM partner_applications").get()
      .count > 0 ||
    rideStore.database.prepare("SELECT COUNT(*) AS count FROM partner_documents").get()
      .count > 0 ||
    rideStore.database
      .prepare(
        "SELECT COUNT(*) AS count FROM finance_records WHERE collection IN ('banks','evidence')",
      )
      .get().count > 0 ||
    rideStore.database
      .prepare(
        "SELECT COUNT(*) AS count FROM admin_staff WHERE json_extract(document, '$.totp') IS NOT NULL",
      )
      .get().count > 0 ||
    rideStore.database
      .prepare("SELECT COUNT(*) AS count FROM admin_assets WHERE scope='FLEET_DOCUMENT'")
      .get().count > 0
  )
    throw new Error(
      "Partner encryption key is missing. Restore it from your key backup to " +
        fileURLToPath(partnerKeyFile) +
        " (or set RUSHBOX_ENCRYPTION_KEY_FILE).",
    );
  partnerKey = randomBytes(32);
  await writeFile(partnerKeyFile, partnerKey, { flag: "wx", mode: 0o600 });
}
if (runtimeDocuments.postgres) {
  const imported = rideStore.database
    .prepare("SELECT report FROM rushbox_data_imports WHERE id=?")
    .get("sqlite-source");
  if (
    imported &&
    JSON.parse(imported.report).encryptionKeySha256 !==
      createHash("sha256").update(partnerKey).digest("hex")
  )
    throw new Error(
      "Configured encryption key does not match the imported data; restore the original key before startup",
    );
}
const partnerEngine = new PartnerEngine(rideStore, accounts, () => state, partnerKey);
const finance = new FinancialRuntime(financialLedger, financialPricing, {
  store: rideStore,
  getState: () => state,
  accounts,
  partners: partnerEngine,
  payments,
});
const financeBanks = new FinancialBankAccounts(finance);
finance.bankAccounts = financeBanks;
finance.transfers = new PaystackTransfers(finance, financeBanks);
finance.treasury = new PaystackTreasury(finance, {
  notify: ({ id, title, ownerIds }) => {
    void enqueue(async () => {
      const next = structuredClone(state);
      for (const ownerId of ownerIds)
        if (!next.notifications.some((row) => row.id === id + ":" + ownerId))
          next.notifications.push({
            id: id + ":" + ownerId,
            customerId:
              next.vendors.find((vendor) => vendor.id === ownerId)?.ownerUserId ||
              ownerId,
            title: "RushBox finance",
            message: title,
            createdAt: new Date().toISOString(),
            read: false,
          });
      await persistDeliveryState(next);
      state.notifications = next.notifications;
      broadcastUpdate();
    }).catch(() => {});
  },
});
setInterval(
  serialJob(() => finance.treasury.monitor()),
  60000,
).unref();
payments.onTransferEvent = (body) => finance.transfers.event(body);
setInterval(
  serialJob(() => finance.transfers.recover()),
  60000,
).unref();
payments.finance = finance;
partnerEngine.finance = finance;
rideEngine.finance = finance;
packageEngine.finance = finance;
const financialCommit = (operation) =>
  enqueue(() =>
    rideStore.transaction((financial) => {
      const result = operation(financial);
      finance.syncBookings(financial);
      return result;
    }),
  );
payments.commit = financialCommit;
rideEngine.commit = financialCommit;
packageEngine.commit = financialCommit;

const servicePayments = new ServicePaymentWorkflow({
  store: rideStore,
  payments,
  finance,
  rides: rideEngine,
  packages: packageEngine,
  notify: (customerId, id, message, service, bookingId) => {
    if (!finance.get("serviceNotifications", id))
      finance.save("serviceNotifications", {
        id,
        customerId,
        message,
        service,
        bookingId,
        createdAt: Date.now(),
      });
    void enqueue(async () => {
      const saved = finance.get("serviceNotifications", id);
      if (!saved || saved.deliveredAt) return;
      const next = structuredClone(state);
      if (!next.notifications.some((row) => row.id === id)) {
        next.notifications.push({
          id,
          customerId,
          title: "RushBox journey",
          message,
          service,
          bookingId,
          createdAt: new Date().toISOString(),
          read: false,
        });
        await persistDeliveryState(next);
        state.notifications = next.notifications;
        broadcastUpdate();
      }
      finance.save("serviceNotifications", { ...saved, deliveredAt: Date.now() });
    }).catch(() => {});
  },
});
new ErrandBudgets(finance, {
  getOrders: () => state.orders,
  notify: servicePayments.notify,
});
finance.servicePayments = servicePayments;
setInterval(() => {
  for (const row of finance
    .list("serviceNotifications")
    .filter((row) => !row.deliveredAt)
    .slice(0, 50))
    servicePayments.notify(
      row.customerId,
      row.id,
      row.message,
      row.service,
      row.bookingId,
    );
}, 5000).unref();
payments.paymentEligibility = (user, service, payload) => {
  if (["taxi", "package"].includes(service) && !payload?.balanceFor)
    servicePayments.eligible(user, service, payload?.serviceBookingId);
};
const checkouts = new WalletCheckouts(payments, {
  refreshQuote: async (user, checkout) => {
    const payload = { ...checkout.payload };
    if (payload.serviceBookingId) return payload;
    if (["taxi", "package"].includes(checkout.service) && !payload.balanceFor) {
      const engine = checkout.service === "taxi" ? rideEngine : packageEngine;
      const quote = await engine.quote(user, {
        pickup: checkout.snapshot.pickup,
        destination: checkout.snapshot.destination,
        category: payload.category,
        package: checkout.snapshot.package,
      });
      payload.quoteId = quote.id;
      payload.paymentAmount =
        checkout.service === "taxi"
          ? quote.categories.find((row) => row.id === payload.category)?.total
          : quote.total;
    } else if (finance.active() && !payload.balanceFor) {
      const quote = await finance.orderQuote(user, checkout.service, payload);
      payload.quoteId = quote.quoteId;
      if (payload.expectedTotal !== undefined) payload.expectedTotal = quote.total;
    } else if (!payload.balanceFor) {
      const quote =
        checkout.service === "food"
          ? quoteFood(state, payload)
          : quoteService(state, payload);
      if (payload.expectedTotal !== undefined) payload.expectedTotal = quote.total;
    }
    return payload;
  },
  validate: async (user, checkout) => {
    if (checkout.payload.serviceBookingId)
      servicePayments.eligible(user, checkout.service, checkout.payload.serviceBookingId);
    if (["taxi", "package"].includes(checkout.service) && checkout.snapshot) {
      const engine = checkout.service === "taxi" ? rideEngine : packageEngine;
      if (!engine.quotes.has(checkout.payload.quoteId))
        engine.quotes.set(checkout.payload.quoteId, checkout.snapshot);
    }
    if (checkout.service === "food") {
      const current = quoteFood(state, checkout.payload);
      const subtotal =
        checkout.financialSnapshot?.subtotalKobo ??
        Math.round(Number(checkout.pricing?.subtotal) * 100);
      if (
        Number.isSafeInteger(subtotal) &&
        Math.round(current.subtotal * 100) !== subtotal
      )
        throw paymentError(
          "Menu prices changed. Preview the current checkout before paying.",
          409,
        );
    }
  },
  findBooking: async (user, checkout, payment) => {
    if (checkout.payload.serviceBookingId) {
      const row = servicePayments.booking(
        rideStore.read(),
        checkout.service,
        checkout.payload.serviceBookingId,
      );
      return row.customerId === user.id && row.paymentId === payment.id ? row : null;
    }
    if (checkout.payload.balanceFor && payment.orderId) return { id: payment.orderId };
    if (checkout.service === "taxi")
      return rideStore
        .read()
        .rides.find(
          (row) =>
            row.customerId === user.id && row.requestId === checkout.payload.requestId,
        );
    if (checkout.service === "package")
      return rideStore
        .read()
        .packages.find(
          (row) =>
            row.customerId === user.id && row.requestId === checkout.payload.requestId,
        );
    recoverPaymentOrders(state);
    return state.orders.find(
      (row) => row.customerId === user.id && row.requestId === checkout.payload.requestId,
    );
  },
  confirm: async (user, checkout, payment) => {
    if (checkout.payload.serviceBookingId) {
      const result = await servicePayments.confirm(user, checkout, payment);
      broadcastUpdate();
      return result;
    }
    const payload = {
      ...checkout.payload,
      paymentMethod: "wallet",
      requiresPayment: true,
      paymentIntentId: payment.id,
    };
    if (payload.balanceFor) return { id: payment.orderId };
    if (checkout.service === "taxi") {
      const result = await rideEngine.create(user, payload);
      broadcastUpdate();
      return result;
    }
    if (checkout.service === "package") {
      const result = await packageEngine.create(user, payload);
      broadcastUpdate();
      return result;
    }
    return enqueue(async () => {
      const next = structuredClone(state);
      recoverPaymentOrders(next);
      const previous = next.orders.find(
        (row) => row.customerId === user.id && row.requestId === payload.requestId,
      );
      if (previous) return previous;
      const approved = payments.authorize(user, payload, checkout.service);
      const quote = finance.active()
        ? finance.orderQuoteOwned(user, payload, approved)
        : null;
      const result = command(
        next,
        "create",
        { ...payload, customerId: user.id },
        { quote },
      );
      rideStore.transaction((financial) => {
        payments.bind(approved, result, checkout.service);
        rideStore.database
          .prepare(
            "INSERT INTO payment_order_outbox VALUES(?,?,?) ON CONFLICT(payment_id) DO UPDATE SET document=excluded.document",
          )
          .run(payment.id, result.id, JSON.stringify(result));
        if (finance.active()) finance.syncBookings(financial, next);
      });
      try {
        await persistDeliveryState(next);
      } catch (error) {
        error.retryablePersistence = true;
        throw error;
      }
      state = next;
      broadcastUpdate();
      return result;
    });
  },
});
setInterval(
  serialJob(() => checkouts.recover()),
  30000,
).unref();
setInterval(
  serialJob(() => payments.retryEvents()),
  60000,
).unref();

const phoneVerification = new PhoneVerification(rideStore, {
  mockSink: (_id, code) => partnerEngine.seal({ code }),
});
partnerEngine.phoneVerification = phoneVerification;
partnerEngine.migrateLegacy();
partnerEngine.project(state);
partnerEngine.syncDeliveryLedger();
const authentication = createAuthentication(
  accounts,
  Date.now,
  async (updatedAccounts) => {
    await runtimeDocuments.write("accounts", updatedAccounts);
  },
  (user, mode) => {
    const status = rideStore.database
      .prepare(
        "SELECT document FROM admin_records WHERE collection='customer-status' AND id=?",
      )
      .get(user.id);
    if (status && JSON.parse(status.document).status === "SUSPENDED") return null;
    // Staff privileges exist only in the independent MFA-protected portal.
    // Customer/partner cookies must never authorize legacy admin APIs or sockets.
    const resolvedUser = partnerEngine.resolveUser(
      user,
      mode === "admin"
        ? "customer"
        : mode || (user.role === "admin" ? "customer" : undefined),
    );
    const staffRow = rideStore.database
      .prepare("SELECT document FROM admin_staff WHERE user_id=?")
      .get(user.id);
    const staff = staffRow && JSON.parse(staffRow.document);
    if (staff?.active && !resolvedUser.roles.includes("ADMIN"))
      resolvedUser.roles.push("ADMIN");
    if (staff && !staff.active)
      resolvedUser.roles = resolvedUser.roles.filter((role) => role !== "ADMIN");
    resolvedUser.restaurantFinanceAccess = state.vendors.some(
      (vendor) => vendor.ownerUserId === user.id && vendor.active !== false,
    );
    return resolvedUser;
  },
  new MobileSessions(rideStore.database),
  phoneVerification,
  accountCredentials,
);
const passwordRecovery = new PasswordRecovery({
  store: rideStore,
  accounts,
  phoneVerification,
  authentication,
  credentials: accountCredentials,
  holdHours: process.env.PASSWORD_RESET_WITHDRAWAL_HOLD_HOURS ?? 24,
});
setInterval(
  serialJob(() => passwordRecovery.recover()),
  30000,
).unref();
// Existing preview bookings belong to the seeded customer account.
for (const order of state.orders) {
  order.customerId ||= "customer-1";
  if (order.type === "taxi" && order.status === "assigned")
    order.offerExpiresAt ||= Date.now() + 60000;
}
if (state.orders.some((order) => order.type === "taxi")) {
  try {
    await writeFile(
      new URL("state.before-rides.json", dataDirectory),
      JSON.stringify(state, null, 2),
      { flag: "wx" },
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}
rideEngine.migrateLegacy(state.orders);
if (state.orders.some((order) => order.type === "package")) {
  try {
    await writeFile(
      new URL("state.before-packages.json", dataDirectory),
      JSON.stringify(state, null, 2),
      { flag: "wx" },
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}
packageEngine.migrateLegacy(state.orders);
// Original JSON remains a backup; all new writes and views exclude migrated taxi records.
state.orders = state.orders.filter((order) => !["taxi", "package"].includes(order.type));
state.pricing.taxi ||= structuredClone(rideCategories);
state.notifications ||= [];
const seedDrivers = initialState().drivers;
for (const driver of state.drivers) {
  const seed = seedDrivers.find((candidate) => candidate.id === driver.id);
  driver.rideCategories ||= seed?.rideCategories || ["economy"];
  if (seed?.location && (!driver.location || driver.location.demo))
    driver.location = seed.location;
}

const streams = new Set();
function broadcastUpdate() {
  rideApi?.broadcast();
  packageApi?.broadcast();
  orderCommunications?.cleanup();
  if (rideApi)
    for (const socket of rideApi.io.sockets.sockets.values()) {
      const user = authentication.userForToken(socket.data.token);
      if (!user) continue;
      const scoped = stateForUser(state, user, {}, customerDisplayProfile);
      socket.emit("order:snapshot", {
        serverTime: Date.now(),
        orders: scoped.orders.filter((order) => order.type === "errand"),
        drivers: scoped.drivers,
      });
    }
  for (const stream of streams) {
    if (authentication.userForToken(stream.token))
      stream.response.write("event: update\ndata: {}\n\n");
  }
}

setInterval(() => {
  const operation = queue.then(async () => {
    finance.tick();
    const nextState = structuredClone(state);
    let paymentChanged = false;
    for (const order of nextState.orders.filter(
      (item) => item.paymentId && item.status === "cancelled",
    )) {
      const payment = payments.get(order.paymentId);
      if (payment && payment.finalAmountMinor === undefined) {
        rideStore.transaction((financial) => {
          payments.settle(financial, order, 0);
          rideStore.database
            .prepare("UPDATE payment_order_outbox SET document=? WHERE payment_id=?")
            .run(JSON.stringify(order), payment.id);
        });
        paymentChanged = true;
      }
    }
    if (reconcileRides(nextState) || paymentChanged) {
      await persistDeliveryState(nextState);
      state = nextState;
      broadcastUpdate();
    }
  });
  queue = operation.catch((error) =>
    console.error("Ride matching update failed:", error.message),
  );
}, 5000).unref();

let paymentReconciliationRunning = false;
setInterval(async () => {
  if (paymentReconciliationRunning || payments.config.mode === "mock") return;
  paymentReconciliationRunning = true;
  try {
    const pending = payments
      .all()
      .filter(
        (item) =>
          item.environment === payments.config.mode &&
          (!item.paidAt || item.status === "REFUND_PENDING"),
      )
      .sort((a, b) =>
        (a.lastCheckedAt || a.createdAt).localeCompare(b.lastCheckedAt || b.createdAt),
      )
      .slice(0, 10);
    for (const item of pending) {
      try {
        const customer = { id: item.customerId };
        if (item.status === "REFUND_PENDING")
          await payments.reconcileRefund(customer, item.id);
        else await payments.verify(customer, item.id);
      } catch {
        console.error("Payment reconciliation remains pending:", item.id);
      }
    }
  } finally {
    paymentReconciliationRunning = false;
  }
}, 60000).unref();

// Security headers for the customer/partner web app. The policy is built from
// the configured map and voice providers so only those third parties can load.
function webAppSecurityHeaders() {
  const origin = (value) => {
    const match = /^(https?|wss?):\/\/([^/?#]+)/i.exec(value || "");
    return match
      ? `${match[1].toLowerCase()}://${match[2].replace(/\{s\}/g, "*")}`
      : null;
  };
  const tiles = origin(
    process.env.MAP_TILE_URL || "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  );
  const voice = [];
  const livekit = origin(process.env.LIVEKIT_URL);
  if (livekit) {
    const host = livekit.replace(/^[a-z]+:\/\//, "");
    const secure = /^(https|wss):/.test(livekit);
    voice.push(
      `${secure ? "wss" : "ws"}://${host}`,
      `${secure ? "https" : "http"}://${host}`,
    );
    if (/\.livekit\.cloud$/i.test(host))
      voice.push("wss://*.livekit.cloud", "https://*.livekit.cloud");
  }
  const google = googleMapsEnabled();
  const googleHosts = [
    "https://*.googleapis.com",
    "https://*.gstatic.com",
    "https://*.google.com",
    "https://*.googleusercontent.com",
  ];
  const policy = {
    "default-src": ["'self'"],
    // The Maps JavaScript API requires eval when it is enabled.
    "script-src": [
      "'self'",
      ...(google
        ? ["https://maps.googleapis.com", "https://maps.gstatic.com", "'unsafe-eval'"]
        : []),
    ],
    "style-src": [
      "'self'",
      "'unsafe-inline'",
      ...(google ? ["https://fonts.googleapis.com"] : []),
    ],
    "font-src": ["'self'", "data:", ...(google ? ["https://fonts.gstatic.com"] : [])],
    "img-src": [
      "'self'",
      "data:",
      "blob:",
      ...(tiles ? [tiles] : []),
      ...(google ? googleHosts : []),
    ],
    "connect-src": [
      "'self'",
      ...voice,
      ...(google ? [...googleHosts, "data:", "blob:"] : []),
    ],
    "media-src": ["'self'", "blob:"],
    "worker-src": ["'self'", "blob:"],
    "frame-src": ["blob:", ...(google ? ["https://*.google.com"] : [])],
    // Partner onboarding previews a selected PDF from a local blob: URL.
    "object-src": ["blob:"],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return {
    "Content-Security-Policy": Object.entries(policy)
      .map(([name, sources]) => `${name} ${[...new Set(sources)].join(" ")}`)
      .join("; "),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(self), geolocation=(self), microphone=(self)",
  };
}
const webAppHeaders = webAppSecurityHeaders();

const tlsEnabled = Boolean(process.env.TLS_CERT_FILE && process.env.TLS_KEY_FILE);
const transport = tlsEnabled ? https : http;
const tlsOptions = tlsEnabled
  ? {
      cert: await readFile(process.env.TLS_CERT_FILE),
      key: await readFile(process.env.TLS_KEY_FILE),
    }
  : {};
const adminApi = createAdminApi({
  store: rideStore,
  accounts,
  authentication,
  partnerEngine,
  rideEngine,
  packageEngine,
  getState: () => state,
  enqueue,
  persist: persistDeliveryState,
  notify: broadcastUpdate,
  photo: (user, id) => packageApi.photo(user, id),
  customerIo: () => rideApi?.io,
  payments,
  phoneVerification,
  financialLedger,
  financialPricing,
  finance,
  financeBanks,
  passwordRecovery,
});
const server = transport.createServer(tlsOptions, async (request, response) => {
  const client = clientInfo(request);
  if (client.secure && process.env.NODE_ENV === "production")
    response.setHeader("Strict-Transport-Security", "max-age=31536000");
  const sendJson = (status, value) => {
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(value));
  };
  try {
    if (request.method === "GET" && request.url?.split("?")[0] === "/healthz") {
      let ready = false;
      try {
        ready = rideStore.database.prepare("SELECT 1 AS ready").get().ready === 1;
      } catch {}
      return sendJson(ready ? 200 : 503, { status: ready ? "ok" : "unavailable" });
    }
    // In production every client request must have arrived over HTTPS. This
    // also catches a proxy that forgets X-Forwarded-Proto or a port exposed
    // directly to the internet. /healthz above stays reachable for probes.
    if (process.env.NODE_ENV === "production" && !client.secure && !client.local)
      return sendJson(403, { error: "HTTPS is required" });
    if (!applyCors(request, response))
      return sendJson(403, { error: "Request origin is not allowed" });
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      return response.end();
    }
    if (
      request.headers.authorization?.startsWith("Bearer rbm_") &&
      !client.secure &&
      !client.local
    )
      return sendJson(403, { error: "Mobile authentication requires HTTPS" });
    if (await adminApi(request, response)) return;
    if (request.url?.startsWith("/api/")) partnerEngine.project(state);
    const token = tokenFromRequest(request);
    const user = authentication.userForToken(token);
    if (request.method === "GET" && request.url?.startsWith("/api/payments/")) {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/api/payments/checkouts") {
        if (!user || user.role !== "customer")
          return sendJson(401, { error: "Sign in to view your checkouts" });
        return sendJson(200, { checkouts: checkouts.list(user) });
      }
      if (url.pathname === "/api/payments/return") {
        const reference =
          url.searchParams.get("reference") || url.searchParams.get("tx_ref");
        const payment = payments
          .all()
          .find(
            (item) =>
              item.reference === reference && item.environment === payments.config.mode,
          );
        // Anyone can open this URL, so ignore the query's transaction_id and ask
        // the provider by our own reference, at most once per 30 seconds.
        const lastChecked = Date.parse(payment?.lastCheckedAt || "") || 0;
        if (payment && !payment.paidAt && Date.now() - lastChecked > 30000) {
          try {
            await payments.verify({ id: payment.customerId }, payment.id);
          } catch {
            /* Pending payments remain recoverable through the authenticated app. */
          }
        }
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        });
        response.end(
          `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>RushBox payment</title><style>body{font:18px system-ui;padding:32px;color:#111827}a{color:#ff6b0a}</style><h1>Return to RushBox</h1><p>Your payment will be checked securely in the app. This page does not confirm payment.</p><a href="rushbox://payments/return">Open RushBox</a>`,
        );
        return;
      }
      if (!user) return sendJson(401, { error: "Please log in" });
      if (!["customer", "partner"].includes(user.role))
        return sendJson(403, { error: "Customer account required" });
      if (url.pathname === "/api/payments/wallet")
        return sendJson(200, payments.wallet(user));
      if (url.pathname.startsWith("/api/payments/by-request/")) {
        const requestId = url.pathname.slice("/api/payments/by-request/".length);
        const row = rideStore.database
          .prepare(
            "SELECT document FROM payment_intents WHERE environment=? AND customer_id=? AND request_id=?",
          )
          .get(payments.config.mode, user.id, requestId);
        return sendJson(200, {
          payment: row ? payments.visible(JSON.parse(row.document)) : null,
        });
      }
      const id = url.pathname.slice("/api/payments/".length);
      return sendJson(200, payments.visible(payments.owned(user, id)));
    }

    if (request.method === "GET" && request.url?.startsWith("/api/rides/shared/")) {
      const url = new URL(request.url, "http://localhost");
      const shared = rideSharing.read(url.pathname.slice("/api/rides/shared/".length));
      if (!shared)
        return sendJson(410, {
          error: "This trip link has ended, expired or been revoked",
        });
      if (url.searchParams.get("format") === "json") return sendJson(200, shared);
      const nonce = randomBytes(18).toString("base64");
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
      });
      return response.end(sharedRidePage(nonce));
    }
    if (request.url === "/map-config.js" && request.method === "GET") {
      response.writeHead(200, {
        "Content-Type": "text/javascript",
        "Cache-Control": "no-store",
      });
      return response.end(
        "window.RUSHBOX_MAP_CONFIG=" +
          JSON.stringify({
            provider: googleMapsEnabled() ? "google" : "leaflet",
            googleBrowserKey: process.env.GOOGLE_MAPS_BROWSER_KEY || "",
            googleMapId: process.env.GOOGLE_MAPS_MAP_ID || "DEMO_MAP_ID",
            tileUrl:
              process.env.MAP_TILE_URL ||
              "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
            attribution:
              process.env.MAP_ATTRIBUTION ||
              '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
          }).replaceAll("<", "\\u003c") +
          ";",
      );
    }
    if (request.url === "/api/partners" && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });

      return sendJson(200, partnerEngine.view(user));
    }
    if (request.url?.startsWith("/api/partners/documents/") && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });
      const document = partnerEngine.document(
        user,
        request.url.slice("/api/partners/documents/".length),
      );
      if (!document) return sendJson(404, { error: "Document not found" });
      response.writeHead(200, {
        "Content-Type": document.mime,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      return response.end(document.bytes);
    }
    if (request.url === "/api/auth/me" && request.method === "GET") {
      return sendJson(200, { user });
    }
    if (request.url === "/api/events" && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      response.write("event: connected\ndata: {}\n\n");
      const stream = { response, token };
      streams.add(stream);
      const heartbeat = setInterval(() => {
        if (!authentication.userForToken(token)) return response.end();
        response.write(": heartbeat\n\n");
      }, 15000);
      response.on("close", () => {
        clearInterval(heartbeat);
        streams.delete(stream);
      });
      return;
    }
    if (request.url === "/api/packages" && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });
      return sendJson(200, {
        ...packageEngine.view(user),
        callsConfigured: packageApi.callsConfigured,
        incomingCalls: packageApi.incomingCalls(user),
      });
    }
    if (request.url?.startsWith("/api/packages/photos/") && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });
      const photo = packageApi.photo(
        user,
        request.url.slice("/api/packages/photos/".length),
      );
      if (!photo) return sendJson(404, { error: "Photo not found" });
      response.writeHead(200, {
        "Content-Type": photo.mime,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      return response.end(photo.content);
    }
    if (
      request.url?.startsWith("/api/errands/voice-notes/") &&
      request.method === "GET"
    ) {
      if (!user) return sendJson(401, { error: "Please log in" });
      const note = errandVoiceNotes.read(
        user,
        request.url.slice("/api/errands/voice-notes/".length),
      );
      if (!note) return sendJson(404, { error: "Voice note not found" });
      response.writeHead(200, {
        "Content-Type": note.mime,
        "Content-Length": note.content.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      return response.end(note.content);
    }
    if (request.url === "/api/rides" && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });
      return sendJson(200, {
        ...rideEngine.view(user),
        callsConfigured: rideApi.callConfigured,
        incomingCalls: rideApi.incomingCalls(user),
      });
    }
    if (request.url?.startsWith("/api/customer-images/") && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });
      const id = request.url.slice("/api/customer-images/".length);
      const row = rideStore.database
        .prepare(
          "SELECT owner_id FROM admin_assets WHERE id=? AND scope='CUSTOMER_IMAGE'",
        )
        .get(id);
      const current = rideStore.read();
      const assigned =
        row &&
        user.role === "partner" &&
        [...current.rides, ...current.packages, ...state.orders].some(
          (job) =>
            job.customerId === row.owner_id &&
            job.driverId === user.driverId &&
            ![
              "completed",
              "cancelled",
              "COMPLETED",
              "CANCELLED",
              "DELIVERED",
              "FAILED",
            ].includes(job.status),
        );
      if (!row || (row.owner_id !== user.id && !assigned))
        return sendJson(404, { error: "Photo not found" });
      const image = new AdminAssets(rideStore.database, partnerEngine).read(
        id,
        "CUSTOMER_IMAGE",
      );
      response.writeHead(200, {
        "Content-Type": image.mime,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      return response.end(image.bytes);
    }
    if (request.url === "/api/state" && request.method === "GET") {
      if (!user) return sendJson(401, { error: "Please log in" });
      return sendJson(200, {
        ...stateForUser(
          state,
          user,
          {
            delivery: candidates(state, "food").filter(
              (driver) =>
                !partnerBusy(driver.id) &&
                driver.location &&
                !driver.location.demo &&
                Date.now() - driver.location.updatedAt <= 120000,
            ),
            taxi: candidates(state, "taxi"),
          },
          customerDisplayProfile,
        ),
        orderCommunication: orderCommunications.view(user),
        serverTime: Date.now(),
      });
    }
    if (request.url?.startsWith("/api/") && request.method === "POST") {
      if (!allowedOrigin(request)) {
        return sendJson(403, { error: "Request origin is not allowed" });
      }
      if (!request.headers["content-type"]?.startsWith("application/json")) {
        return sendJson(415, { error: "Use JSON for API requests" });
      }
      const bodyChunks = [];
      let bodyBytes = 0;
      for await (const chunk of request) {
        bodyChunks.push(Buffer.from(chunk));
        bodyBytes += Buffer.byteLength(chunk);
        if (
          bodyBytes >
          (["/api/partners/upload", "/api/partners/profile"].includes(request.url)
            ? 4200000
            : request.url === "/api/errands/budget/receipt"
              ? 7100000
              : request.url === "/api/packages/photo"
                ? 1500000
                : request.url === "/api/errands/voice-note"
                  ? 1400000
                  : 20000)
        ) {
          return sendJson(413, { error: "Request too large" });
        }
      }
      const rawBody = Buffer.concat(bodyChunks);
      if (request.url === "/api/payments/webhook")
        return sendJson(200, await payments.webhook(request.headers, null, rawBody));
      const body = JSON.parse(rawBody.toString("utf8") || "{}");
      if (request.url.startsWith("/api/auth/password/")) {
        if (!client.secure && !client.local)
          return sendJson(403, { error: "Password recovery requires HTTPS" });
        const operation = request.url.slice("/api/auth/password/".length);
        if (operation === "request")
          return sendJson(202, passwordRecovery.request(body, client.ip));
        if (operation === "verify")
          return sendJson(200, await passwordRecovery.verify(body, client.ip));
        if (operation === "reset") {
          const result = await enqueue(() => passwordRecovery.reset(body, client.ip));
          for (const socket of rideApi.io.sockets.sockets.values())
            if (!authentication.userForToken(socket.data.token)) socket.disconnect(true);
          return sendJson(200, result);
        }
        return sendJson(404, { error: "Unknown recovery operation" });
      }

      if (request.url.startsWith("/api/phone/")) {
        // Only the configured local mobile proxy supplies this header. Never trust
        // arbitrary forwarding headers from a LAN client or expose a mock-code API.
        if (!client.secure && !client.local)
          return sendJson(403, { error: "Phone verification requires HTTPS" });
        // A direct local caller (the dev mobile proxy) may name the real client;
        // traffic through a trusted reverse proxy never may.
        const address =
          client.local && request.headers["x-rushbox-client-ip"]
            ? String(request.headers["x-rushbox-client-ip"]).slice(0, 100)
            : client.ip;
        if (body.purpose !== "registration" && !user)
          return sendJson(401, { error: "Please sign in" });
        if (request.url === "/api/phone/send") {
          if (body.purpose === "partner" && body.phone !== user.phone)
            return sendJson(400, {
              error: "Verify your account phone number or use Change phone number.",
            });
          return sendJson(
            200,
            await phoneVerification.send(
              body,
              address,
              body.purpose === "registration" ? null : user.id,
            ),
          );
        }
        if (request.url === "/api/phone/verify")
          return sendJson(
            200,
            await phoneVerification.verify(
              body,
              address,
              body.purpose === "registration" ? null : user.id,
            ),
          );
        if (request.url === "/api/phone/status") {
          const item = phoneVerification.get(body.challengeId);
          if (item.ownerId !== (body.purpose === "registration" ? null : user.id))
            return sendJson(404, { error: "Verification request not found" });
          return sendJson(200, phoneVerification.visible(item));
        }
        if (request.url === "/api/phone/change") {
          limitPartnerRequests(user, "phone-change");
          return sendJson(200, await authentication.changePhone(body, user));
        }
        return sendJson(404, { error: "Unknown phone verification operation" });
      }

      if (request.url.startsWith("/api/mobile/auth/")) {
        if (!client.secure && !client.local)
          return sendJson(403, { error: "Mobile authentication requires HTTPS" });
        // Native clients omit Origin. Browser callers retain the same-origin guard above.
        const operation = request.url.slice("/api/mobile/auth/".length);
        if (operation === "biometric-capabilities") {
          if (!authentication.userForToken(token))
            return sendJson(401, { error: "Please sign in again" });
          return sendJson(200, {
            version: 1,
            deviceScoped: true,
            absoluteExpiryDays: 30,
          });
        }
        if (operation === "refresh") {
          limitPartnerRequests({ id: "mobile-refresh:" + client.ip }, "refresh");
          return sendJson(200, authentication.mobileRefresh(body.refreshToken));
        }
        if (operation === "biometric-login") {
          limitPartnerRequests({ id: "mobile-refresh:" + client.ip }, "refresh");
          const result = authentication.mobileBiometricLogin(body.refreshToken);
          adminApi.mobileSecurityEvent(result.user.id, "MOBILE_BIOMETRIC_LOGIN");
          return sendJson(200, result);
        }
        if (operation === "remove-device") {
          if (!authentication.userForToken(token))
            return sendJson(401, { error: "Please sign in again" });
          adminApi.mobileSecurityEvent(
            authentication.userForToken(token).id,
            "MOBILE_DEVICE_REMOVED",
          );
          authentication.mobileRevokeInstallation(token);
          return sendJson(200, { success: true });
        }
        if (operation === "biometric-disable") {
          if (!authentication.userForToken(token))
            return sendJson(401, { error: "Please sign in again" });
          authentication.mobileRevokeBiometric(token);
          adminApi.mobileSecurityEvent(
            authentication.userForToken(token).id,
            "MOBILE_BIOMETRIC_DISABLED",
          );
          return sendJson(200, { success: true });
        }
        if (["login", "signup"].includes(operation)) {
          if (
            typeof body.deviceId !== "string" ||
            !/^[a-zA-Z0-9_-]{16,100}$/.test(body.deviceId)
          )
            return sendJson(400, { error: "A valid installation ID is required" });
          const result =
            operation === "login"
              ? authentication.login(body.phone, body.password, client.ip)
              : await authentication.signup(body, client.ip);
          if (result.error) return sendJson(result.status, { error: result.error });
          try {
            return sendJson(
              operation === "signup" ? 201 : 200,
              authentication.mobileExchange(result.token, body.deviceId),
            );
          } finally {
            authentication.logout(result.token);
          }
        }
        if (operation === "logout") {
          authentication.mobileRevokeInstallation(body.refreshToken);
          authentication.mobileRevokeInstallation(token);
          // Refresh-based logout also works after the short-lived access token expires.
          if (
            typeof body.refreshToken === "string" &&
            /^rbm_r_[a-f0-9]{64}$/.test(body.refreshToken)
          )
            authentication.logout(body.refreshToken);
          authentication.logout(token);
          for (const socket of rideApi.io.sockets.sockets.values())
            if (!authentication.userForToken(socket.data.token)) socket.disconnect(true);
          return sendJson(200, { success: true });
        }
        return sendJson(404, { error: "Unknown mobile authentication operation" });
      }
      if (request.url === "/api/auth/signup") {
        const result = await authentication.signup(body, client.ip);
        if (result.error) return sendJson(result.status, { error: result.error });
        response.setHeader("Set-Cookie", sessionCookie(result.token, client.secure));
        return sendJson(201, { user: result.user });
      }
      if (request.url === "/api/auth/login") {
        const result = authentication.login(body.phone, body.password, client.ip);
        if (result.error) return sendJson(result.status, { error: result.error });
        response.setHeader("Set-Cookie", sessionCookie(result.token, client.secure));
        return sendJson(200, { user: result.user });
      }
      if (request.url === "/api/auth/logout") {
        authentication.logout(token);
        response.setHeader("Set-Cookie", sessionCookie("", client.secure));
        return sendJson(200, { success: true });
      }
      if (!user) return sendJson(401, { error: "Please log in" });
      if (request.url.startsWith("/api/finance/")) {
        limitPartnerRequests(user, "finance");
        finance.requireActive();
        const member = finance.member(user, body.restaurantId ?? null);
        const financeOwnerId = member.restaurantId || user.id;
        const operation = request.url.slice("/api/finance/".length);
        if (operation === "summary") {
          const kinds = member.services.includes("RESTAURANT")
            ? ["RESTAURANT_AVAILABLE", "RESTAURANT_PENDING"]
            : member.services.includes("TAXI_DRIVER")
              ? ["DRIVER_AVAILABLE", "DRIVER_PENDING", "RIDER_AVAILABLE", "RIDER_PENDING"]
              : ["RIDER_AVAILABLE", "RIDER_PENDING"];
          const subscriptions = member.services
            .filter((service) => service !== "RESTAURANT")
            .map((service) =>
              finance.subscriptions.ensure(
                user.id,
                service === "TAXI_DRIVER" ? "taxi" : "rider",
                { companyFleet: member.category === "COMPANY_FLEET" },
              ),
            );
          const withdrawals = finance.list("withdrawals", financeOwnerId);
          return sendJson(200, {
            environment: financialLedger.environment,
            category: member.category,
            restaurantId: member.restaurantId || null,
            restaurants: state.vendors
              .filter(
                (vendor) => vendor.ownerUserId === user.id && vendor.active !== false,
              )
              .map((vendor) => ({ id: vendor.id, name: vendor.name })),
            balances: Object.fromEntries(
              kinds.map((kind) => [kind, financialLedger.balance(kind, financeOwnerId)]),
            ),
            reservedKobo: withdrawals
              .filter((row) =>
                [
                  "PENDING",
                  "APPROVED",
                  "AWAITING_FUNDS",
                  "REQUIRES_REVIEW",
                  "PROCESSING",
                ].includes(row.status),
              )
              .reduce((sum, row) => sum + row.amountKobo + row.feeKobo, 0),
            totalWithdrawnKobo: withdrawals
              .filter((row) => row.status === "PAID")
              .reduce((sum, row) => sum + row.amountKobo, 0),
            journals: financialLedger.journals({ owner: financeOwnerId }),
            totalEarnedKobo: financialLedger
              .journals({ owner: financeOwnerId })
              .flatMap((row) =>
                row.metadata.bookingId || row.reference.startsWith("company-period:")
                  ? row.lines
                  : [],
              )
              .filter(
                (line) =>
                  line.owner_id === financeOwnerId &&
                  [
                    "DRIVER_AVAILABLE",
                    "RIDER_AVAILABLE",
                    "DRIVER_PENDING",
                    "RIDER_PENDING",
                    "RESTAURANT_AVAILABLE",
                    "RESTAURANT_PENDING",
                  ].includes(line.kind),
              )
              .reduce((sum, line) => sum + line.credit_kobo, 0),
            reminders: finance.list("reminders", user.id).filter((row) => {
              const period = finance.get("subscriptions", row.subscriptionId);
              return (
                period &&
                (period.paymentStatus === "UNPAID" ||
                  (financialLedger.now() < period.endAt &&
                    finance.subscriptions.status(period).reminderDue))
              );
            }),
            debtKobo:
              financialLedger.balance("PARTNER_DEBT", user.id) +
              financialLedger.balance("CASH_CHARGE_RECEIVABLE", user.id),
            withdrawals,
            subscriptions,
            subscriptionHistory: finance.list("subscriptions", user.id),
            banks: financeBanks.list(financeOwnerId),
            withdrawalRules: financialPricing.require().config.withdrawal,
            withdrawalPolicy: {
              mode: member.restaurantId
                ? finance.treasury.policy().mode
                : finance.treasury.policy().partnerMode,
              bankChangeHoldHours: finance.treasury.policy().bankChangeHoldHours,
              emergencyPaused: finance.treasury.policy().emergencyPaused,
            },
            payoutsEnabled:
              !finance.treasury.policy().emergencyPaused &&
              financialPricing.require().config.withdrawal.enabled &&
              (financialLedger.environment !== "live" || finance.livePayoutsApproved),
            payments: payments
              .all()
              .filter(
                (row) =>
                  row.customerId === user.id &&
                  row.environment === payments.config.mode &&
                  row.purpose === "subscription",
              )
              .map((row) => payments.visible(row)),
          });
        }
        if (operation === "banks")
          return sendJson(200, { banks: await financeBanks.banks() });
        if (operation === "bank-save")
          return sendJson(
            200,
            await financeBanks.save(user, body, () =>
              Boolean(authentication.userForToken(token)),
            ),
          );
        if (operation === "withdraw")
          return sendJson(
            200,
            await enqueue(async () => {
              if (!authentication.userForToken(token))
                throw paymentError("Session expired", 401);
              finance.reauthenticate(user, body.password);
              const bank = finance.get("banks", body.bankId);
              if (
                !["DRIVER_AVAILABLE", "RIDER_AVAILABLE", "RESTAURANT_AVAILABLE"].includes(
                  body.kind,
                )
              )
                throw paymentError("Choose a partner earnings account", 403);
              if (
                !member.services.includes(
                  body.kind === "RESTAURANT_AVAILABLE"
                    ? "RESTAURANT"
                    : body.kind === "DRIVER_AVAILABLE"
                      ? "TAXI_DRIVER"
                      : "DELIVERY_RIDER",
                )
              )
                throw paymentError("This earnings account is not authorized", 403);
              if (member.status !== "ACTIVE")
                throw paymentError(
                  "Active partner approval is required for withdrawal",
                  403,
                );
              const withdrawal = finance.reserveWithdrawal(
                financeOwnerId,
                body.kind,
                body,
                bank,
                { automaticPartnerRequest: body.kind !== "RESTAURANT_AVAILABLE" },
              );
              return (await finance.treasury.process(withdrawal.id)) || withdrawal;
            }),
          );
        if (operation === "subscription-pay")
          return sendJson(
            200,
            await enqueue(() => {
              if (!authentication.userForToken(token))
                throw paymentError("Session expired", 401);
              finance.reauthenticate(user, body.password);
              if (body.authorizeDeduction !== true)
                throw paymentError(
                  "Explicit earnings deduction authorization is required",
                );
              return finance.subscriptions.payFromEarnings(user.id, body.id);
            }),
          );
        return sendJson(404, { error: "Unknown finance operation" });
      }
      if (request.url.startsWith("/api/payments/")) {
        if (!["customer", "partner"].includes(user.role))
          return sendJson(403, { error: "Customer account required" });
        limitPartnerRequests(user, "payment");
        if (request.url === "/api/payments/release-checkout") {
          const existing = payments
            .all()
            .find(
              (item) =>
                item.environment === payments.config.mode &&
                item.customerId === user.id &&
                item.payload?.requestId === body.requestId &&
                item.service === body.service,
            );
          if (existing && existing.status !== "REFUNDED")
            await payments.abandon(user, existing.id);
          return sendJson(200, { status: "RELEASED" });
        }
        if (request.url === "/api/payments/checkouts")
          return sendJson(200, await checkouts.open(user, body));
        const checkoutOperation =
          /^\/api\/payments\/checkouts\/([^/]+)\/(fund|complete|refresh)$/.exec(
            request.url,
          );
        if (checkoutOperation) {
          const result =
            checkoutOperation[2] === "fund"
              ? await checkouts.fund(user, checkoutOperation[1])
              : checkoutOperation[2] === "refresh"
                ? await checkouts.refresh(user, checkoutOperation[1])
                : await checkouts.complete(user, checkoutOperation[1]);
          broadcastUpdate();
          return sendJson(200, result);
        }
        if (request.url === "/api/payments/preview") {
          if (body.service === "subscription") {
            finance.requireActive();
            finance.member(user);
            const period = finance.get("subscriptions", body.payload?.subscriptionId);
            if (
              !period ||
              period.ownerId !== user.id ||
              period.paymentStatus !== "UNPAID"
            )
              throw paymentError("Unpaid subscription not found", 404);
            return sendJson(200, {
              amount: period.amountKobo / 100,
              environment: payments.config.mode,
            });
          }
          const priced = await payments.quote(user, body.service, body.payload);
          return sendJson(200, {
            amount: priced.amount,
            pricing: priced.breakdown || null,
            environment: payments.config.mode,
          });
        }
        if (request.url === "/api/payments/initiate")
          return sendJson(200, await payments.initiate(user, body));
        const match =
          /^\/api\/payments\/([^/]+)\/(verify|simulate|refund|refund-check)$/.exec(
            request.url,
          );
        if (!match) return sendJson(404, { error: "Payment operation not found" });
        const [, id, operation] = match;
        const result =
          operation === "verify"
            ? await payments.verify(user, id, body.transactionId)
            : operation === "simulate"
              ? await payments.simulate(user, id, body.outcome, body.method)
              : operation === "refund"
                ? await payments.refund(user, id)
                : await payments.reconcileRefund(user, id);
        broadcastUpdate();
        return sendJson(200, result);
      }
      if (
        request.url.startsWith("/api/partners/") ||
        request.url.startsWith("/api/orders/")
      )
        limitPartnerRequests(user, request.url.split("/").pop());
      if (request.url.startsWith("/api/errands/")) {
        const operation = request.url.slice("/api/errands/".length);
        limitPartnerRequests(user, "errand-" + operation);
        if (operation.startsWith("budget/")) {
          const result = await financialCommit(() => {
            if (!authentication.userForToken(token))
              throw paymentError("Session expired", 401);
            if (operation === "budget/view")
              return finance.errandBudgets.view(user, body.id);
            if (operation === "budget/receipt")
              return finance.errandBudgets.receipt(user, body);
            if (operation === "budget/read-receipt")
              return finance.errandBudgets.readReceipt(user, body.id);
            if (operation === "budget/update")
              return finance.errandBudgets.riderWrite(user, body);
            if (operation === "budget/approve")
              return finance.errandBudgets.approveAdditional(user, body);
            throw paymentError("Shopping operation not found", 404);
          });
          broadcastUpdate();
          return sendJson(200, result);
        }
        if (operation === "voice-note")
          return sendJson(201, errandVoiceNotes.upload(user, body));
        if (operation === "voice-note/delete")
          return sendJson(200, errandVoiceNotes.remove(user, body));
        if (operation === "route")
          return sendJson(200, { route: await errandRoute(state, user, body) });
        if (operation === "tracking")
          return sendJson(200, await errandTracking(() => state, user, body));
        const result = await enqueue(async () => {
          const current = authentication.userForToken(token);
          if (!current) throw new Error("Session expired");
          const next = structuredClone(state);
          recoverPaymentOrders(next);
          const result = rideStore.transaction((financial) => {
            const result = changeCustomerErrand(next, current, operation, body);
            finance.syncBookings(financial, next);
            for (const order of next.orders.filter(
              (row) => row.paymentId && row.financeSnapshot,
            ))
              rideStore.database
                .prepare(
                  "INSERT INTO payment_order_outbox VALUES(?,?,?) ON CONFLICT(payment_id) DO UPDATE SET document=excluded.document",
                )
                .run(order.paymentId, order.id, JSON.stringify(order));
            return result;
          });
          await persistDeliveryState(next);
          state = next;
          broadcastUpdate();
          return result;
        });
        return sendJson(200, result);
      }
      if (request.url.startsWith("/api/orders/"))
        return sendJson(
          200,
          await orderCommunications.handle(
            user,
            request.url.slice("/api/orders/".length),
            body,
            () => Boolean(authentication.userForToken(token)),
          ),
        );
      if (request.url === "/api/auth/mode") {
        const result = await enqueue(async () => {
          const current = authentication.userForToken(token);
          authentication.switchMode(token, body.mode, true);
          if (current.role === "partner" && body.mode !== "partner") {
            if (partnerEngine.busy(current.driverId))
              throw new Error("Finish active jobs before switching to customer mode");
            const driver = state.drivers.find((driver) => driver.id === current.driverId);
            if (driver) {
              driver.online = false;
              driver.location = null;
              await persistDeliveryState(state);
            }
          }
          return authentication.switchMode(token, body.mode);
        });
        for (const socket of rideApi.io.sockets.sockets.values())
          if (socket.data.token === token) socket.disconnect(true);
        return sendJson(200, { user: result });
      }
      if (
        ["/api/partners/places", "/api/partners/recommendations"].includes(request.url)
      ) {
        if (user.role !== "admin") throw new Error("Admin access required");
        if (request.url.endsWith("/places"))
          return sendJson(200, { places: await searchPlaces(body.query) });
        const order = state.orders.find(
          (order) => order.id === body.orderId && ["food", "errand"].includes(order.type),
        );
        if (!order) throw new Error("Delivery order not found");
        return sendJson(200, {
          riders: await deliveryRecommendations(
            state,
            rideStore.read(),
            order,
            body.pickup,
          ),
        });
      }
      if (request.url === "/api/partners/banks")
        return sendJson(200, { banks: await financeBanks.banks() });
      if (request.url === "/api/partners/bank-verify")
        return sendJson(
          200,
          await financeBanks.verifyApplication(user, body, () =>
            Boolean(authentication.userForToken(token)),
          ),
        );
      if (request.url.startsWith("/api/partners/")) {
        const result = await enqueue(async () => {
          const current = authentication.userForToken(token);
          if (!current) throw new Error("Session expired");
          const result = partnerEngine.handle(
            current,
            request.url.slice("/api/partners/".length),
            body,
          );
          partnerEngine.project(state);
          await persistDeliveryState(state);
          return result;
        });
        broadcastUpdate();
        return sendJson(200, result);
      }
      if (request.url.startsWith("/api/packages/"))
        return sendJson(
          200,
          await packageApi.handle(
            user,
            request.url.slice("/api/packages/".length),
            body,
            () => Boolean(authentication.userForToken(token)),
          ),
        );
      if (
        ["/api/create", "/api/service-quote"].includes(request.url) &&
        body.type === "package"
      )
        return sendJson(400, {
          error: "Send Package uses the dedicated map booking API, not the delivery cart",
        });
      if (request.url.startsWith("/api/rides/")) {
        return sendJson(
          200,
          await rideApi.handle(user, request.url.slice(11), body, () =>
            Boolean(authentication.userForToken(token)),
          ),
        );
      }
      if (request.url === "/api/create" && body.type === "taxi")
        return sendJson(400, { error: "Use the dedicated /api/rides/create endpoint" });
      if (request.url === "/api/driver-location") {
        if (
          body.capturedAt !== undefined &&
          (!Number.isFinite(body.capturedAt) ||
            Date.now() - body.capturedAt > 30000 ||
            body.capturedAt > Date.now() + 10000)
        )
          return sendJson(400, {
            error: "GPS observation is stale or has an invalid timestamp",
          });
        if (body.demo) return sendJson(400, { error: "Sample GPS is not accepted" });
        const driver = state.drivers.find((driver) => driver.id === user.driverId);
        if (!body.stop && driver?.location && !driver.location.demo) {
          const elapsed = (Date.now() - driver.location.updatedAt) / 1000;
          if (elapsed < 2)
            return sendJson(429, {
              error: "Location updates are limited to one every two seconds",
            });
          const { distanceMetres } = await import("./ride-providers.js");
          if (elapsed < 120 && distanceMetres(driver.location, body) / elapsed > 75)
            return sendJson(400, {
              error: "GPS jump rejected; waiting for a reliable position",
            });
        }
      }
      const action = request.url.slice(5);
      if (!authorizeAction(user, action, body, state)) {
        return sendJson(403, { error: "Your account cannot perform this action" });
      }
      if (request.url === "/api/quote") {
        return sendJson(
          200,
          finance.active()
            ? await finance.orderQuote(user, "food", body)
            : quoteFood(state, body),
        );
      }
      if (request.url === "/api/service-quote" && body.type === "taxi")
        return sendJson(400, { error: "Taxi booking is separate from delivery carts" });
      if (request.url === "/api/service-quote") {
        return sendJson(
          200,
          finance.active()
            ? await finance.orderQuote(user, body.type, body)
            : quoteService(state, body),
        );
      }
      if (request.url === "/api/ride-options") {
        return sendJson(400, { error: "Use /api/rides/quote for driving-route fares" });
      }
      const pendingCommand = queue.then(async () => {
        const nextState = structuredClone(state);
        recoverPaymentOrders(nextState);
        if (
          !authentication.userForToken(token) ||
          !authorizeAction(user, action, body, nextState)
        ) {
          throw new Error("Session or permissions changed. Please log in again.");
        }
        const payload = action === "create" ? { ...body, customerId: user.id } : body;
        if (["assign", "reassign-delivery", "advance"].includes(action))
          finance.requireFulfillmentPayment(
            nextState.orders.find((row) => row.id === payload.id),
          );
        if (
          action === "approve" &&
          nextState.drivers.find((driver) => driver.id === payload.id)?.userId
        )
          throw new Error(
            "Use partner application review and fleet operations for linked accounts",
          );
        if (
          ["assign", "reassign-delivery"].includes(action) &&
          partnerBusy(payload.driverId)
        )
          throw new Error("Partner already has an active ride or package assignment");
        if (
          ["assign", "reassign-delivery"].includes(action) &&
          payload.pickupCoordinates
        ) {
          const order = nextState.orders.find((order) => order.id === payload.id);
          if (order && !order.pickupCoordinates)
            order.pickupCoordinates = coordinates(payload.pickupCoordinates);
        }
        if (["assign", "reassign-delivery"].includes(action)) {
          const driver = nextState.drivers.find(
            (driver) => driver.id === payload.driverId,
          );
          const order = nextState.orders.find((order) => order.id === payload.id);
          if (!finance.canReceive(driver || {}, order?.type))
            throw paymentError(
              "Partner subscription does not permit new delivery jobs",
              409,
            );
          if (
            !driver?.location ||
            driver.location.demo ||
            Date.now() - driver.location.updatedAt > 120000
          )
            throw new Error(
              "Delivery dispatch requires a fresh real partner GPS location",
            );
          if (driver.userId && driver.userId === order?.customerId)
            throw new Error("A partner cannot fulfill their own customer booking");
        }
        if (
          action === "create" &&
          (payload.requiresPayment ||
            payments.config.walletFirst ||
            ["food", "errand"].includes(payload.type)) &&
          !payload.paymentIntentId
        )
          throw paymentError(
            "Complete verified checkout before creating this order",
            402,
          );
        const prepaid =
          action === "create" && payload.paymentIntentId
            ? payments.authorize(user, payload, payload.type)
            : null;
        if (action === "create" && finance.active() && !prepaid)
          throw paymentError(
            "Complete verified checkout before creating this order",
            402,
          );
        const financialQuote =
          action === "create" && finance.active()
            ? finance.orderQuoteOwned(user, payload, prepaid)
            : null;
        if (action === "advance") {
          const order = nextState.orders.find((row) => row.id === payload.id);
          if (
            order?.status === "assigned" &&
            !finance.canReceive(
              nextState.drivers.find((row) => row.id === order.driverId) || {},
              order.type,
            )
          )
            throw paymentError(
              "Renew your rider subscription before accepting a new job",
              409,
            );
        }
        // An errand voice note must belong to this customer and not to another
        // errand; it is linked only once the order exists.
        const voiceNoteMs =
          action === "create" && payload.type === "errand" && payload.voiceNoteId
            ? errandVoiceNotes.assertClaimable(
                user,
                payload.voiceNoteId,
                nextState.orders.find(
                  (order) =>
                    order.requestId === payload.requestId && order.customerId === user.id,
                )?.id ?? null,
              )
            : null;
        const result = command(nextState, action, payload, { quote: financialQuote });
        if (action === "create" && result?.type === "errand" && payload.voiceNoteId) {
          result.voiceNoteId = payload.voiceNoteId;
          result.voiceNoteMs = voiceNoteMs;
          errandVoiceNotes.attach(payload.voiceNoteId, result.id);
        }
        if (prepaid)
          rideStore.transaction(() => {
            payments.bind(
              payments.authorize(user, payload, payload.type),
              result,
              payload.type,
            );
            rideStore.database
              .prepare(
                "INSERT INTO payment_order_outbox VALUES (?,?,?) ON CONFLICT(payment_id) DO UPDATE SET document=excluded.document",
              )
              .run(prepaid.id, result.id, JSON.stringify(result));
          });
        reconcileRides(nextState);
        if (finance.active())
          rideStore.transaction((financial) => {
            finance.syncBookings(financial, nextState);
            for (const order of nextState.orders.filter(
              (row) => row.paymentId && row.financeSnapshot,
            ))
              rideStore.database
                .prepare(
                  "INSERT INTO payment_order_outbox VALUES (?,?,?) ON CONFLICT(payment_id) DO UPDATE SET document=excluded.document",
                )
                .run(order.paymentId, order.id, JSON.stringify(order));
          });
        await persistDeliveryState(nextState);
        state = nextState;
        if (action === "advance") partnerEngine.syncDeliveryLedger();
        broadcastUpdate();
        if (user.role === "partner") {
          const { pin, ...visibleResult } = result;
          return visibleResult;
        }
        return result;
      });
      queue = pendingCommand.catch(() => {});
      return sendJson(200, await pendingCommand);
    }
    if (apiOnly) return sendJson(404, { error: "Not found" });
    const routes = {
      "/": "index.html",
      "/app.js": "app.js",
      "/package-details-steps.js": "package-details-steps.js",
      "/design-system.css": "design-system.css",
      "/theme.css": "theme.css",
      "/theme.js": "theme.js",
      "/theme-init.js": "theme-init.js",
      "/ui.js": "ui.js",
      "/ui-icons.bundle.js": "ui-icons.bundle.js",
      "/bottom-sheet.js": "bottom-sheet.js",
      "/communication-ui.js": "communication-ui.js",
      "/trip-presentation.js": "trip-presentation.js",
      "/partner-workspace.js": "partner-workspace.js",
      "/style.css": "style.css",
      "/food.js": "food.js",
      "/customer-pages.js": "customer-pages.js",
      "/account.js": "account.js",
      "/partner-onboarding.js": "partner-onboarding.js",
      "/partner-admin.js": "partner-admin.js",
      "/order-communications.js": "order-communications.js",
      "/services.js": "services.js",
      "/auth.js": "auth.js",
      "/ride.js": "ride.js",
      "/ride-map.js": "ride-map.js",
      "/google-map.bundle.js": "google-map.bundle.js",
      "/google-address.js": "google-address.js",
      "/booking-address-card.js": "booking-address-card.js",
      "/ride-workspaces.js": "ride-workspaces.js",
      "/ride-live.js": "ride-live.js",
      "/driver-gps.js": "driver-gps.js",
      "/package.js": "package.js",
      "/package-live.js": "package-live.js",
      "/package-workspaces.js": "package-workspaces.js",
    };
    const vendorFiles = {
      "/vendor/leaflet.js": ["leaflet/dist/leaflet.js", "text/javascript"],
      "/vendor/leaflet.css": ["leaflet/dist/leaflet.css", "text/css"],
      "/vendor/livekit.js": [
        "livekit-client/dist/livekit-client.umd.js",
        "text/javascript",
      ],
    };
    if (vendorFiles[request.url]) {
      const [file, contentType] = vendorFiles[request.url];
      response.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=86400",
      });
      return response.end(
        await readFile(new URL("../../node_modules/" + file, import.meta.url)),
      );
    }
    // Debug builds are for phone testing only: off unless explicitly enabled,
    // and never served in production.
    if (
      request.method === "GET" &&
      request.url === "/downloads/rushbox-android-debug.apk" &&
      process.env.RUSHBOX_SERVE_DEBUG_APK === "true" &&
      process.env.NODE_ENV !== "production"
    ) {
      const apk = new URL(
        "../../mobile/build/app/outputs/flutter-apk/app-debug.apk",
        import.meta.url,
      );
      try {
        const binary = await readFile(apk);
        response.writeHead(200, {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": 'attachment; filename="rushbox-android-debug.apk"',
          "Content-Length": binary.length,
          "Cache-Control": "no-store",
        });
        return response.end(binary);
      } catch (error) {
        if (error.code === "ENOENT")
          return sendJson(404, { error: "Android test build is not available" });
        throw error;
      }
    }
    const filename = routes[request.url];
    if (!filename) {
      return sendJson(404, { error: "Not found" });
    }
    response.writeHead(200, {
      ...webAppHeaders,
      "Cache-Control": "no-store",
      "Content-Type": filename.endsWith(".css")
        ? "text/css"
        : filename.endsWith(".js")
          ? "text/javascript"
          : "text/html",
    });
    response.end(await readFile(new URL(filename, frontendDirectory)));
  } catch (error) {
    const visible = publicError(error, request.method + " " + request.url?.split("?")[0]);
    if (response.headersSent) return response.end();
    sendJson(visible.status, {
      error: visible.message,
      ...(error.code === "FOOD_PRICE_CHANGED" ? { code: error.code } : {}),
    });
  }
});
adminApi.attachServer(server);
rideApi = createRideApi(
  server,
  authentication,
  rideEngine,
  enqueue,
  broadcastUpdate,
  async (user, payload) => {
    const next = structuredClone(state);
    const driver = next.drivers.find((driver) => driver.id === payload.id);
    if (!driver) throw new Error("Driver not found");
    const membership = partnerEngine
      .documents("partner_memberships")
      .find((member) => member.driverId === driver.id);
    if (membership) {
      if (partnerEngine.busy(driver.id))
        throw new Error(
          "Resolve active jobs before suspending or restoring this partner",
        );
      partnerEngine.transaction(() => {
        membership.status = payload.suspended === true ? "SUSPENDED" : "ACTIVE";
        partnerEngine.saveMember(membership);
        partnerEngine.audit(user, "PARTNER_STATUS_CHANGED", membership.userId, {
          status: membership.status,
        });
      });
    }
    driver.suspended = payload.suspended === true;
    if (driver.suspended) {
      driver.online = false;
      driver.location = null;
    }
    next.audit.unshift({
      id: crypto.randomUUID(),
      action: driver.suspended ? "Driver suspended" : "Driver restored",
      reference: driver.id,
      at: new Date().toISOString(),
      actor: user.id,
    });
    await persistDeliveryState(next);
    state = next;
    partnerEngine.project(state);
    return { updated: true };
  },
  (id) => accounts.some((account) => account.id === id),
);
packageApi = createPackageApi({
  io: rideApi.io,
  authentication,
  engine: packageEngine,
  enqueue,
  notify: broadcastUpdate,
  manageRider: async (user, payload) => {
    const next = structuredClone(state);
    const rider = next.drivers.find(
      (rider) => rider.id === payload.id && ["delivery", "both"].includes(rider.role),
    );
    if (!rider) throw new Error("Delivery rider not found");
    if (user.role === "partner" && user.driverId === rider.id && payload.profilePhoto)
      rider.profilePhoto = payload.profilePhoto;
    else {
      if (user.role !== "admin") throw new Error("Admin access required");
      const profile = payload.deliveryProfile;
      if (
        !profile ||
        !["company", "independent"].includes(profile.fleetType) ||
        typeof profile.enabled !== "boolean" ||
        !Number.isFinite(profile.maxWeightKg) ||
        profile.maxWeightKg < 0.1 ||
        profile.maxWeightKg > 100 ||
        !Array.isArray(profile.sizes) ||
        !profile.sizes.length ||
        profile.sizes.some((size) => !["small", "medium", "large"].includes(size)) ||
        !Array.isArray(profile.zoneIds) ||
        profile.zoneIds.some(
          (id) =>
            !packageEngine.store
              .read()
              .packageSettings.zones.some((zone) => zone.id === id),
        )
      )
        throw new Error("Invalid delivery rider capacity or service zones");
      if (rider.userId) {
        const member = partnerEngine.membership(rider.userId);
        const fleetType = member.category === "COMPANY_FLEET" ? "company" : "independent";
        if (profile.fleetType !== fleetType)
          throw new Error("Fleet affiliation is managed in Partner operations");
        partnerEngine.transaction(() => {
          member.deliveryPreferences = profile;
          partnerEngine.saveMember(member);
          partnerEngine.audit(user, "DELIVERY_CAPACITY_UPDATED", member.userId);
        });
      }
      rider.deliveryProfile = {
        enabled: profile.enabled,
        fleetType: profile.fleetType,
        maxWeightKg: profile.maxWeightKg,
        sizes: profile.sizes,
        zoneIds: profile.zoneIds,
      };
    }
    next.audit.unshift({
      id: crypto.randomUUID(),
      action: "Delivery rider profile updated",
      reference: rider.id,
      actor: user.id,
      at: new Date().toISOString(),
    });
    await persistDeliveryState(next);
    state = next;
    return { updated: true };
  },
});
orderCommunications = createOrderCommunications({
  store: rideStore,
  getState: () => state,
  io: rideApi.io,
  authentication,
  enqueue,
  notify: broadcastUpdate,
});
const port = process.env.PORT || 3000;
// Behind a same-host reverse proxy the backend must not be reachable directly.
const host =
  process.env.HOST ||
  (trustProxyMode() !== "loopback" &&
  (process.env.NODE_ENV === "production" || process.argv.includes("--lan"))
    ? "0.0.0.0"
    : "127.0.0.1");
if (trustProxyMode() === "loopback" && !["127.0.0.1", "::1", "localhost"].includes(host))
  throw new Error("RUSHBOX_TRUST_PROXY=loopback requires HOST=127.0.0.1");

server.listen(port, host, () => {
  const actualPort = server.address().port;
  console.log(
    `RushBox local demo: ${tlsEnabled ? "https" : "http"}://127.0.0.1:${actualPort}`,
  );
  if (host === "0.0.0.0") {
    console.log(
      `Phone preview: ${tlsEnabled ? "https" : "http"}://<your-computer-Wi-Fi-IP>:${actualPort}`,
    );
  }
});
import { ServicePaymentWorkflow } from "./service-payment-workflow.js";
