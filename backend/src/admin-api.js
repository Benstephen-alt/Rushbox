import { resourcePermissions, requiredFor } from "./admin-permissions.js";
import {
  importSummary,
  locationConfirmed,
  normalName,
  productConfirmed,
  stableId,
  validMenuPrice,
} from "./menu-import.js";
import { AdminSecurity, adminError, adminRoles } from "./admin-security.js";
import { walletBalance, inFinancialEnvironment } from "./finance.js";
import { AdminFinance } from "./admin-finance.js";
import { randomUUID, randomBytes } from "node:crypto";
import { Server } from "socket.io";
import { deliveryRecommendations } from "./delivery-matching.js";
import { command } from "./domain.js";
import { coordinates } from "./ride-providers.js";
import { packageClosed } from "./package-rules.js";
import ExcelJS from "exceljs";
import { rideCategories } from "./rides.js";
import { payoutAvailable } from "./partner-finance.js";
import { AdminAssets } from "./admin-assets.js";
import { restaurantProfile, validateCatalogImage } from "./restaurant-catalog.js";
import {
  applyLifecycle,
  applyProductFlags,
  menuCategories,
  publicationStatus,
  restaurantReadiness,
  restaurantSummary,
  saveCategories,
} from "./restaurant-lifecycle.js";
import { SupportCommunications } from "./support-communications.js";
import { tokenFromRequest } from "./auth.js";
import { publicError } from "./http-errors.js";
import { clientInfo } from "./client-address.js";
import { operationalReports } from "./admin-reports.js";

const actor = (session) => ({ id: session.userId, role: "admin", name: session.name });
const permissionFor = {
  customers: "customers",
  rides: "operations",
  packages: "operations",
  orders: "operations",
  partners: "partners",
  applications: "partners",
  fleet: "fleet",
  vendors: "vendors",
  ledger: "finance",
  payments: "finance",
  wallets: "finance",
  settlements: "finance",
  cash: "finance",
  support: "support",
  audit: "audit",
  staff: "staff",
  notifications: "notifications",
  settings: "settings",
  "pricing-history": "settings",
  "vendor-settlements": "finance",
  "service-performance": "overview",
  "partner-performance": "operations",
  "revenue-breakdown": "finance",
  "fleet-performance": "finance",
  "customer-activity": "customers",
};
function page(rows, url) {
  const query = (url.searchParams.get("q") || "").toLowerCase().slice(0, 100);
  const status = url.searchParams.get("status");
  const filtered = rows.filter(
    (row) =>
      (!query || JSON.stringify(row).toLowerCase().includes(query)) &&
      (!status || row.status === status),
  );
  const size = Math.max(1, Math.min(100, Number(url.searchParams.get("size")) || 20));
  const current = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
  return {
    rows: filtered.slice((current - 1) * size, current * size),
    total: filtered.length,
    page: current,
    size,
    statuses: [
      ...new Set(
        rows.map((row) => row.status).filter((status) => typeof status === "string"),
      ),
    ].sort(),
  };
}
export function createAdminApi({
  store,
  accounts,
  authentication,
  partnerEngine,
  rideEngine,
  packageEngine,
  getState,
  enqueue,
  persist,
  notify,
  photo,
  customerIo,
  payments,
  phoneVerification,
  passwordRecovery,
  financialLedger,
  financialPricing,
  finance: financialRuntime,
  financeBanks,
}) {
  const security = new AdminSecurity(store, accounts, authentication, partnerEngine);
  if (financialRuntime?.treasury) financialRuntime.treasury.security = security;
  security.rbac.context = {
    getState,
    store,
    financialPricing,
    financialRuntime,
    partners: partnerEngine,
    payments,
  };
  const finance = new AdminFinance(store, accounts, security, getState);
  const adminOrigin = new URL(process.env.ADMIN_ORIGIN || "http://127.0.0.1:3200");
  if (
    adminOrigin.protocol !== "https:" &&
    !["127.0.0.1", "localhost", "[::1]"].includes(adminOrigin.hostname)
  )
    throw new Error("Admin origin must use HTTPS outside loopback.");
  const db = store.database;
  const assets = new AdminAssets(db, partnerEngine);
  let adminIo;
  const support = new SupportCommunications({
    db,
    security,
    customerIo,
    customerUser: (socket) => authentication.userForToken(socket.data.token),
    adminIo: () => adminIo,
    notify,
  });
  const tickets = new Map();
  const records = (collection) =>
    db
      .prepare("SELECT document FROM admin_records WHERE collection=?")
      .all(collection)
      .map((row) => JSON.parse(row.document));
  const save = (collection, record) =>
    db
      .prepare(
        "INSERT INTO admin_records VALUES (?, ?, ?) ON CONFLICT(collection,id) DO UPDATE SET document=excluded.document",
      )
      .run(collection, record.id, JSON.stringify(record));
  const cookie = (token, request, maxAge = 28800) =>
    `rushbox_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${adminOrigin.protocol === "https:" ? "; Secure" : ""}`;
  function rowsFor(resource, range = {}) {
    const state = getState();
    const financial = store.read();
    financial.ledger = financial.ledger.filter((entry) => inFinancialEnvironment(entry));
    switch (resource) {
      case "service-performance":
        return operationalReports(
          state,
          financial,
          accounts,
          partnerEngine.documents("partner_memberships"),
          range.from,
          range.to,
        ).serviceRows;
      case "partner-performance":
        return operationalReports(
          state,
          financial,
          accounts,
          partnerEngine.documents("partner_memberships"),
          range.from,
          range.to,
        ).partnerRows;
      case "revenue-breakdown":
        return operationalReports(
          state,
          financial,
          accounts,
          partnerEngine.documents("partner_memberships"),
          range.from,
          range.to,
        ).revenueRows;
      case "fleet-performance":
        return operationalReports(
          state,
          financial,
          accounts,
          partnerEngine.documents("partner_memberships"),
          range.from,
          range.to,
        ).fleetRows;
      case "customer-activity":
        return operationalReports(
          state,
          financial,
          accounts,
          partnerEngine.documents("partner_memberships"),
          range.from,
          range.to,
        ).customerRows;
      case "customers":
        return accounts.map(({ id, name, phone, email, role, createdAt }) => ({
          id,
          name,
          phone,
          email,
          role,
          createdAt,
          status:
            records("customer-status").find((row) => row.id === id)?.status || "ACTIVE",
        }));
      case "rides":
        return financial.rides.map(({ pin, pickupPin, ...ride }) => ride);
      case "packages":
        return financial.packages.map(({ deliveryCode, ...delivery }) => delivery);
      case "orders":
        return state.orders.map(({ pin, ...order }) => order);
      case "partners":
        return partnerEngine.documents("partner_memberships");
      case "applications":
        return partnerEngine
          .view({ id: "admin-portal", role: "admin" })
          .applications.map((application) => ({
            ...application,
            fields: {
              ...application.fields,
              bankAccountNumber: application.fields.bankAccountNumber
                ? "••••••" + application.fields.bankAccountNumber.slice(-4)
                : undefined,
            },
          }));
      case "fleet":
        return partnerEngine.documents("fleet_vehicles");
      case "vendors":
        return state.vendors.map((vendor) => ({
          ...vendor,
          status: vendor.importSource
            ? vendor.status
            : vendor.active === false
              ? "SUSPENDED"
              : "ACTIVE",
          needsProfileImage: !vendor.profileImageId,
          orders: state.orders
            .filter((order) => order.vendorId === vendor.id)
            .map(({ id, number, status, vendorStatus, subtotal, total, createdAt }) => ({
              id,
              number,
              status,
              vendorStatus,
              subtotal,
              total,
              createdAt,
            })),
        }));
      case "payments":
        return payments
          ? payments.all().map((item) => ({
              ...payments.visible(item),
              customer:
                accounts.find((account) => account.id === item.customerId)?.name ||
                item.customerId,
            }))
          : [];
      case "ledger":
        return store.read().ledger.map((entry) => ({
          ...entry,
          environment: entry.environment || "legacy",
        }));
      case "settlements":
        return finance.list();
      case "vendor-settlements":
        return state.vendors.map((vendor) => {
          const entries = financial.ledger.filter(
            (entry) => entry.vendorId === vendor.id,
          );
          const accrued = entries
            .filter((entry) => entry.kind === "vendor_earning")
            .reduce((sum, entry) => sum + entry.amount, 0);
          const paid = entries
            .filter((entry) => entry.kind === "vendor_payout")
            .reduce((sum, entry) => sum + entry.amount, 0);
          const pending = finance
            .list()
            .filter(
              (request) =>
                request.vendorId === vendor.id &&
                ["PENDING", "APPROVED"].includes(request.status),
            )
            .reduce((sum, request) => sum + request.amount, 0);
          const unreconciledLegacyOrders = state.orders.filter(
            (order) =>
              order.vendorId === vendor.id &&
              order.status === "completed" &&
              !Number.isFinite(order.vendorCommissionRate),
          ).length;
          return {
            id: vendor.id,
            name: vendor.name,
            accruedEarnings: accrued,
            verifiedPayouts: paid,
            outstanding: financialRuntime?.active()
              ? financialLedger.balance("RESTAURANT_AVAILABLE", vendor.id) / 100
              : accrued - paid,
            pendingApproval: pending,
            unreconciledLegacyOrders,
          };
        });
      case "cash":
        return [
          ...financial.rides
            .filter((job) => job.paymentMethod === "cash")
            .map((job) => ({ job, service: "rides" })),
          ...financial.packages
            .filter((job) => job.paymentMethod === "cash")
            .map((job) => ({ job, service: "packages" })),
        ].map(({ job, service }) => {
          const ledger = financial.ledger.filter(
            (entry) => entry.rideId === job.id || entry.packageId === job.id,
          );
          const sum = (kinds) =>
            ledger
              .filter((entry) => kinds.includes(entry.kind))
              .reduce((total, entry) => total + entry.amount, 0);
          const outstanding =
            sum(["commission_receivable", "company_cash_receivable"]) -
            sum(["commission_settled", "company_cash_settled"]);
          return {
            id: job.id,
            service,
            driverId: job.driverId || job.riderId,
            amountDue: sum(["cash_due"]),
            amountCollected: sum(["cash_collected"]),
            outstandingRemittance: outstanding,
            status: job.paymentStatus,
            createdAt: job.createdAt,
          };
        });
      case "wallets":
        return accounts
          .filter((account) => account.role !== "admin")
          .map((account) => ({
            id: account.id,
            name: account.name,
            balance: financialRuntime?.active()
              ? financialLedger.balance("CUSTOMER_WALLET", account.id) / 100
              : walletBalance(financial, account.id),
            reserved: financial.ledger
              .filter((entry) => entry.customerId === account.id)
              .reduce(
                (sum, entry) =>
                  sum +
                  (entry.kind === "wallet_hold"
                    ? entry.amount
                    : entry.kind === "wallet_release"
                      ? -entry.amount
                      : 0),
                0,
              ),
          }));
      case "support":
        return partnerEngine
          .view({ id: "admin-portal", role: "admin" })
          .supportTickets.map((ticket) => ({
            ...ticket,
            ...records("support-metadata").find((record) => record.id === ticket.id),
          }));
      case "audit":
        return db
          .prepare("SELECT document FROM admin_audit ORDER BY rowid DESC LIMIT 1000")
          .all()
          .map((row) => {
            const event = JSON.parse(row.document);
            return {
              ...event,
              administrator:
                accounts.find((account) => account.id === event.actorId)?.name ||
                (event.actorId === "anonymous" ? "Unrecognized sign-in" : event.actorId),
              module: event.detail?.module || event.action.split(/[/_]/)[0],
              result: event.detail?.result || "Recorded",
            };
          });
      case "staff":
        return db
          .prepare("SELECT document FROM admin_staff")
          .all()
          .map((row) => {
            const staff = JSON.parse(row.document);
            return {
              id: staff.userId,
              name: accounts.find((account) => account.id === staff.userId)?.name,
              role: staff.role,
              status: staff.active ? "ACTIVE" : "DISABLED",
              mfa: Boolean(staff.totp),
            };
          });
      case "notifications":
        return records("announcements").reverse();
      case "settings":
        return [
          {
            id: "business",
            name: "Business profile",
            ...(state.businessProfile || { businessName: "RushBox" }),
          },
          {
            id: "taxi",
            name: "Taxi pricing and zones",
            ...financial.settings,
            fares: financial.settings.fares || rideCategories,
          },
          {
            id: "packages",
            name: "Package pricing and zones",
            ...financial.packageSettings,
          },
          { id: "food", name: "Food delivery pricing", ...state.pricing },
        ];
      case "pricing-history":
        return records("pricing-history").reverse();
      default:
        throw adminError("Module not found", 404);
    }
  }
  const handle = async function (request, response) {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/support" || url.pathname.startsWith("/api/support/")) {
      try {
        const token = tokenFromRequest(request);
        const user = authentication.userForToken(token);
        if (!user) throw adminError("Please sign in.", 401);
        const viewer = {
          kind: "user",
          userId: user.id,
          name: user.name,
          sessionValid: () => Boolean(authentication.userForToken(token)),
        };
        let result;
        if (request.method === "GET" && url.pathname === "/api/support")
          result = support.view(viewer);
        else if (
          request.method === "GET" &&
          url.pathname.startsWith("/api/support/thread/")
        )
          result = support.thread(
            viewer,
            url.pathname.slice("/api/support/thread/".length),
          );
        else if (request.method === "POST") {
          if (
            request.headers.origin &&
            new URL(request.headers.origin).host !== request.headers.host
          )
            throw adminError("Origin is not allowed.");
          if (!request.headers["content-type"]?.startsWith("application/json"))
            throw adminError("Use JSON.", 415);
          let buffer = "";
          for await (const chunk of request) {
            buffer += chunk;
            if (Buffer.byteLength(buffer) > 6000)
              throw adminError("Request too large.", 413);
          }
          const payload = JSON.parse(buffer || "{}");
          if (url.pathname === "/api/support/message")
            result = await enqueue(() => {
              if (!authentication.userForToken(token))
                throw adminError("Session expired.", 401);
              return support.message(viewer, payload);
            });
          else if (url.pathname === "/api/support/call-token")
            result = await support.callToken(viewer, payload);
          else throw adminError("Support action not found.", 404);
        } else throw adminError("Support route not found.", 404);
        response.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(JSON.stringify(result));
      } catch (error) {
        const visible = publicError(error, "Support " + url.pathname);
        response.writeHead(visible.status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        response.end(JSON.stringify({ error: visible.message }));
      }
      return true;
    }
    if (url.pathname.startsWith("/api/vendor-images/") && request.method === "GET") {
      try {
        const image = assets.read(
          url.pathname.slice("/api/vendor-images/".length),
          "VENDOR_IMAGE",
        );
        response.writeHead(200, {
          "Content-Type": image.mime,
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(image.bytes);
      } catch {
        response.writeHead(404);
        response.end();
      }
      return true;
    }
    if (!url.pathname.startsWith("/api/admin/")) return false;
    let requestSession = null;
    let executingApprovalId = null;
    const projectAction = url.pathname.slice("/api/admin/".length);
    const send = (status, value) => {
      if (status === 200 && request.method === "GET")
        value = security.rbac.project(projectAction, value, requestSession);
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(JSON.stringify(value));
      return true;
    };
    try {
      if (adminOrigin.protocol === "http:" && !clientInfo(request).local)
        throw adminError(
          "The local admin API is available only through this computer's loopback interface.",
        );
      const token = request.headers.cookie?.match(
        /(?:^|;\s*)rushbox_admin=([a-f0-9]{64})(?:;|$)/,
      )?.[1];
      const session = security.session(token);
      requestSession = session;
      let authorizationBody = {};
      const authorize = (permission) => {
        const current = security.session(token);
        security.rbac.authorize(
          current,
          action,
          request.method,
          authorizationBody,
          url.searchParams.get("resource"),
        );
        security.require(current, permission);
        return current;
      };
      const enqueueAuthorized = (permission, operation) =>
        enqueue(() => {
          authorize(permission);
          return operation();
        });
      partnerEngine.project(getState());
      const action = url.pathname.slice("/api/admin/".length);
      if (request.method === "GET")
        security.rbac.authorize(
          session,
          action,
          "GET",
          {},
          url.searchParams.get("resource"),
        );
      if (
        request.method === "GET" &&
        (action === "vendor-directory" || action === "vendor-detail")
      ) {
        authorize("vendors");
        const state = getState();
        const bankAccounts = financialRuntime?.list("banks") || [];
        if (action === "vendor-directory")
          return send(200, {
            restaurants: state.vendors.map((vendor) => {
              const row = restaurantSummary(vendor, { orders: state.orders, bankAccounts });
              const name = (id) =>
                accounts.find((account) => account.id === id)?.name || "Administrator";
              const owner = vendor.ownerUserId
                ? accounts.find((account) => account.id === vendor.ownerUserId)
                : null;
              return {
                ...row,
                contactName: vendor.contactName || "",
                partner: owner
                  ? { name: owner.name, phoneVerified: Boolean(owner.phoneVerified) }
                  : null,
                suspension: row.suspension
                  ? { ...row.suspension, administrator: name(row.suspension.by) }
                  : null,
                review: row.review
                  ? { ...row.review, administrator: name(row.review.by) }
                  : null,
              };
            }),
            serverTime: new Date().toISOString(),
          });
        const vendor = state.vendors.find((row) => row.id === url.searchParams.get("id"));
        if (!vendor) throw adminError("Restaurant not found.", 404);
        const has = (permission) =>
          security.rbac.isSuper(session) || session.permissions.includes(permission);
        const staffName = (id) =>
          id ? accounts.find((account) => account.id === id)?.name || "Administrator" : null;
        const owner = vendor.ownerUserId
          ? accounts.find((account) => account.id === vendor.ownerUserId)
          : null;
        const activity = db
          .prepare(
            "SELECT document FROM admin_audit WHERE document LIKE ? ORDER BY rowid DESC LIMIT 200",
          )
          .all(`%${vendor.id}%`)
          .map((row) => JSON.parse(row.document))
          .filter(
            (event) => event.target === vendor.id || event.detail?.vendorId === vendor.id,
          )
          .map((event) => ({
            id: event.id,
            action: event.action,
            change: event.detail?.action,
            reason: event.detail?.reason,
            result: event.detail?.result,
            administrator: staffName(event.actorId),
            createdAt: event.createdAt,
          }));
        const settlement =
          has("finance.settlements.view") || has("finance")
            ? rowsFor("vendor-settlements").find((row) => row.id === vendor.id) || null
            : null;
        return send(200, {
          restaurant: {
            ...vendor,
            lifecycleHistory: (vendor.lifecycleHistory || []).map((entry) => ({
              ...entry,
              administrator: staffName(entry.by),
            })),
            suspension: vendor.suspension
              ? { ...vendor.suspension, administrator: staffName(vendor.suspension.by) }
              : null,
            review: vendor.review
              ? { ...vendor.review, administrator: staffName(vendor.review.by) }
              : null,
          },
          summary: restaurantSummary(vendor, { orders: state.orders, bankAccounts }),
          readiness: restaurantReadiness(vendor, { bankAccounts }),
          categories: menuCategories(vendor),
          owner: owner
            ? {
                id: owner.id,
                name: owner.name,
                phone: owner.phone,
                phoneVerified: Boolean(owner.phoneVerified),
              }
            : null,
          orders: state.orders
            .filter((order) => order.vendorId === vendor.id)
            .map((order) => ({
              id: order.id,
              number: order.number,
              status: order.status,
              vendorStatus: order.vendorStatus,
              customer:
                accounts.find((account) => account.id === order.customerId)?.name ||
                "Customer",
              items: (order.items || []).map((item) => ({
                name: item.name,
                quantity: item.quantity,
              })),
              subtotal: order.subtotal,
              total: order.total,
              paymentMethod: order.paymentMethod,
              createdAt: order.createdAt,
            }))
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
          finance: settlement
            ? {
                ...settlement,
                commissionRate: vendor.commissionRate ?? null,
                deliveryPricing: vendor.deliveryPricing || null,
                bankAccounts: bankAccounts
                  .filter((row) => row.ownerId === vendor.id)
                  .map((row) => financeBanks.visible(row)),
              }
            : null,
          activity,
          serverTime: new Date().toISOString(),
        });
      }
      if (request.method === "GET" && action === "finance-v2") {
        authorize("finance");
        return send(200, {
          treasury: financialRuntime.treasury?.snapshot(),
          notificationCandidates: accounts
            .filter(
              (account) =>
                security.staff(account.id)?.active &&
                security.rbac
                  .effective(account.id)
                  .permissions.some((permission) =>
                    ["finance.reconciliation.view", "finance.revenue.view"].includes(
                      permission,
                    ),
                  ),
            )
            .map((account) => ({ id: account.id, name: account.name })),
          paymentConfiguration: {
            provider: "Paystack",
            environment: payments.config.mode,
            credentialsConfigured: Boolean(payments.config.secret),
            feeBearer: payments.config.feeBearer || "business",
            channels: payments.config.methods.filter((value) => value !== "opay"),
            walletFundingEnabled:
              payments.config.mode !== "live" ||
              payments.config.walletFundingApproved === true,
            webhookAuthentication: payments.config.webhookSecret
              ? "Timestamped signing secret"
              : "HMAC-SHA512 API secret",
            webhookPath: "/api/payments/webhook",
            callbackPath: "/api/payments/return",
            publicOrigin: payments.config.origin,
            transfersEnabled: Boolean(
              financialRuntime.transfers?.enabled &&
              (payments.config.mode !== "live" ||
                financialRuntime.transfers?.liveApproved),
            ),
          },
          checkouts: (payments.checkouts?.all() || []).map((row) => {
            const value = payments.checkouts.visible(row);
            return {
              id: row.id,
              customer:
                accounts.find((account) => account.id === row.customerId)?.name ||
                "Customer",
              service: row.service,
              status: value.status,
              totalKobo: row.totalKobo,
              quotedWalletKobo: row.quotedWalletKobo,
              shortfallKobo: value.shortfallKobo,
              fundingKobo: value.fundingKobo,
              quotedFundingKobo: row.quotedFundingKobo,
              walletCreditStatus: value.fundingPayment?.paidAt
                ? "Wallet funded"
                : "Awaiting funding",
              orderPaymentStatus:
                row.status === "COMPLETED" ? "Payment completed" : "Awaiting completion",
              expiresAt: row.expiresAt,
              createdAt: row.createdAt,
            };
          }),
          webhookBacklog: db
            .prepare(
              "SELECT count(*) AS count FROM provider_webhook_events WHERE status != 'PROCESSED'",
            )
            .get().count,
          environment: financialLedger.environment,
          pricing: financialPricing.current(),
          pricingHistory: financialPricing.history(),
          trialBalance: financialLedger.trialBalance(),
          journals: financialLedger.journals(),
          migration: financialLedger.migrationReport(),
          active: financialRuntime?.active() || false,
          transactions: payments
            .all()
            .filter((row) => row.environment === financialLedger.environment)
            .slice(0, 1000)
            .map((row) => payments.visible(row)),
          activationSnapshot: financialRuntime?.activationSnapshot(),
          activations: financialRuntime?.list("activations") || [],
          subscriptions:
            financialRuntime
              ?.list("subscriptions")
              .map((row) => financialRuntime.subscriptions.status(row)) || [],
          withdrawals: financialRuntime?.list("withdrawals") || [],
          banks:
            financialRuntime?.list("banks").map((row) => financeBanks.visible(row)) || [],
          evidence:
            financialRuntime?.list("evidence").map(({ encrypted, ...row }) => row) || [],
          cash: financialRuntime?.list("cash") || [],
          allocations: financialRuntime?.list("allocations") || [],
          budgets: financialRuntime?.list("budgets") || [],
          shoppingExpenses: financialRuntime?.list("budgetExpenses") || [],
          shoppingRequests: financialRuntime?.list("budgetRequests") || [],
          shoppingDisbursements: financialRuntime?.list("budgetDisbursements") || [],
          unpaidJourneys: [
            ...store.read().rides.map((row) => ({ ...row, service: "taxi" })),
            ...store.read().packages.map((row) => ({ ...row, service: "package" })),
          ]
            .filter(
              (row) =>
                row.paymentWorkflowVersion === 3 &&
                !row.paymentId &&
                !["TRIP_COMPLETED", "CANCELLED"].includes(row.status),
            )
            .map((row) => ({
              id: row.id,
              service: row.service,
              status: row.status,
              customer:
                accounts.find((account) => account.id === row.customerId)?.name ||
                "Customer",
              amountKobo: Math.round(
                (row.finalFare ?? row.estimatedFare ?? row.estimatedFee) * 100,
              ),
              pickup: row.pickup?.label,
              destination: row.destination?.label,
            })),
          audit: store.database
            .prepare(
              "SELECT document FROM finance_audit WHERE environment=? ORDER BY created_at DESC LIMIT 500",
            )
            .all(financialLedger.environment)
            .map((row) => JSON.parse(row.document)),
        });
      }
      if (request.method === "GET" && action === "termii") {
        authorize("settings");
        return send(200, {
          ...phoneVerification.summary(),
          recoveryEvents: passwordRecovery?.summary() || [],
        });
      }
      let body = {};
      if (request.method === "POST") {
        const allowed = process.env.ADMIN_ORIGIN || "http://127.0.0.1:3200";
        if (request.headers.origin !== allowed)
          throw adminError("Admin origin is not allowed.");
        if (!request.headers["content-type"]?.startsWith("application/json"))
          throw adminError("Use JSON.", 415);
        let buffer = "";
        for await (const chunk of request) {
          buffer += chunk;
          if (
            Buffer.byteLength(buffer) >
            (action === "finance-v2/evidence-upload"
              ? 7100000
              : [
                    "rbac/invitations",
                    "rbac/accounts",
                    "fleet/document",
                    "vendors/image",
                    "vendors/save",
                    "vendors/promotion",
                  ].includes(action)
                ? 4200000
                : 100000)
          )
            throw adminError("Request too large.", 413);
        }
        body = JSON.parse(buffer || "{}");
        if (action === "activation/start")
          return send(
            200,
            await security.rbac.activationStart(
              body,
              clientInfo(request).ip,
              phoneVerification,
            ),
          );
        if (action === "activation/finish")
          return send(
            200,
            await security.rbac.activationFinish(
              body,
              clientInfo(request).ip,
              phoneVerification,
            ),
          );
        authorizationBody = { ...body };
        if (action === "finance/review")
          authorizationBody.kind = finance.list().find((row) => row.id === body.id)?.kind;
        if (action === "login")
          return send(200, security.login(body, clientInfo(request).ip));
        if (action === "verify") {
          const result = security.verify(
            body,
            clientInfo(request).ip,
            request.headers["user-agent"],
          );
          response.setHeader("Set-Cookie", cookie(result.token, request));
          return send(200, {
            ...result.session,
            businessName: getState().businessProfile?.businessName || "RushBox",
          });
        }
        security.csrf(session, request.headers["x-csrf-token"]);
        security.limit("admin-actions:" + session.userId, 120);
      }
      if (!session) throw adminError("Sign in to the admin portal.", 401);
      security.rbac.authorize(
        session,
        action,
        request.method,
        authorizationBody,
        url.searchParams.get("resource"),
      );
      if (action === "step-up") return send(200, security.stepUp(session, body.code));
      if (action === "rbac/financial-approvals") {
        if (!session.permissions.some((p) => p.startsWith("finance.")))
          throw adminError("Finance access required.");
        return send(200, { rows: security.rbac.approvals.list(session) });
      }
      if (action === "rbac/financial-approvals/review")
        return send(200, security.rbac.approvals.review(session, body));
      if (action === "rbac/approval-policy")
        return send(200, security.rbac.approvals.configure(session, body));
      if (action === "rbac/invitations/revoke") {
        security.rbac.requireSuper(session);
        security.requireFreshMfa(session);
        db.prepare(
          "UPDATE admin_invitations SET status='REVOKED' WHERE id=? AND status='PENDING'",
        ).run(body.id);
        security.audit(session.userId, "ADMIN_INVITATION_REVOKED", body.id);
        return send(200, { success: true });
      }
      if (action === "rbac/session/revoke") {
        security.rbac.requireSuper(session);
        for (const row of db
          .prepare("SELECT token_hash,document FROM admin_sessions")
          .all()) {
          const value = JSON.parse(row.document);
          const publicId =
            value.id ||
            (await import("node:crypto"))
              .createHash("sha256")
              .update(row.token_hash)
              .digest("hex")
              .slice(0, 32);
          if (publicId === body.id) {
            db.prepare("DELETE FROM admin_sessions WHERE token_hash=?").run(
              row.token_hash,
            );
            security.audit(session.userId, "ADMIN_SESSION_REVOKED", value.userId, {
              sessionReference: publicId,
            });
          }
        }
        return send(200, { success: true });
      }
      if (action.startsWith("rbac/avatar/")) {
        const image = db
          .prepare(
            "SELECT mime,content FROM admin_assets WHERE id=? AND scope='ADMIN_PROFILE'",
          )
          .get(action.slice("rbac/avatar/".length));
        if (!image) throw adminError("Profile image not found.", 404);
        response.writeHead(200, {
          "Content-Type": image.mime,
          "Cache-Control": "private, max-age=300",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(image.content);
        return true;
      }
      if (action === "rbac") {
        const result = security.rbac.snapshot(session); // Super Admin only.
        result.mobileSessions = db
          .prepare(
            `SELECT s.id, s.user_id, s.device_id, s.mode, s.expires_at, s.revoked_at,
            MAX(c.consumed_at) AS last_used_at
           FROM mobile_sessions s LEFT JOIN mobile_credentials c ON c.session_id=s.id
           GROUP BY s.id, s.user_id, s.device_id, s.mode, s.expires_at, s.revoked_at
           ORDER BY s.expires_at DESC LIMIT 200`,
          )
          .all()
          .map((row) => ({
            id: row.id,
            account:
              accounts.find((account) => account.id === row.user_id)?.name ||
              "Unavailable account",
            kind: row.device_id.endsWith("_bio")
              ? "Biometric device credential"
              : "Mobile app session",
            mode: row.mode === "partner" ? "Partner" : "Customer",
            issuedAt: row.expires_at - 30 * 24 * 60 * 60 * 1000,
            expiresAt: row.expires_at,
            lastUsedAt: row.last_used_at,
            active: row.revoked_at == null && row.expires_at > Date.now(),
          }));
        return send(200, result);
      }
      if (action === "rbac/mobile-session/revoke") {
        security.rbac.requireSuper(session);
        security.requireFreshMfa(session);
        const row = db.prepare("SELECT * FROM mobile_sessions WHERE id=?").get(body.id);
        if (!row) return send(404, { error: "Mobile session not found" });
        const installation = row.device_id.replace(/_bio$/, "");
        db.prepare(
          "UPDATE mobile_sessions SET revoked_at=? WHERE user_id=? AND device_id IN (?, ?)",
        ).run(Date.now(), row.user_id, installation, installation + "_bio");
        security.audit(session.userId, "MOBILE_DEVICE_SESSIONS_REVOKED", row.user_id, {
          sessionReference: row.id,
        });
        return send(200, { success: true });
      }
      if (action === "rbac/roles")
        return send(200, security.rbac.updateRole(session, body));
      if (action === "rbac/accounts")
        return send(200, security.rbac.updateAccount(session, body));
      if (action === "rbac/invitations")
        return send(200, security.rbac.invite(session, body));
      if (action === "rbac/revoke-sessions") {
        security.rbac.requireSuper(session);
        security.rbac.revoke(body.userId, session.userId);
        return send(200, { success: true });
      }
      if (request.method === "POST") {
        const approval = security.rbac.approvals.guard(session, action, body);
        if (approval?.approvalRequired) return send(202, approval);
        if (approval?.executing) executingApprovalId = approval.executing;
      }
      if (request.method === "GET") {
        if (action === "session")
          return send(200, {
            ...session,
            businessName: getState().businessProfile?.businessName || "RushBox",
          });
        const history = action.match(/^(customers|partners)\/([^/]+)\/history$/);
        if (history) {
          const [, resource, userId] = history;
          authorize(resource === "customers" ? "customers" : "partners");
          const member =
            resource === "partners" ? partnerEngine.membership(userId) : null;
          if (
            !accounts.some((account) => account.id === userId) ||
            (resource === "partners" && !member)
          )
            throw adminError("Account not found.", 404);
          const financial = store.read();
          const visible = (job) =>
            resource === "customers"
              ? job.customerId === userId
              : job.driverId === member.driverId || job.riderId === member.driverId;
          const jobs = [
            ...financial.rides.map((job) => ({ ...job, type: "taxi" })),
            ...financial.packages.map((job) => ({ ...job, type: "package" })),
            ...getState().orders,
          ]
            .filter(visible)
            .map((job) => ({
              id: job.id,
              type: job.type,
              status: job.status,
              createdAt: job.createdAt,
              paymentMethod: job.paymentMethod || "NOT_RECORDED",
              paymentStatus: job.paymentStatus || "NOT_RECORDED",
              amount:
                job.finalFare ??
                job.finalFee ??
                job.estimatedFare ??
                job.estimatedFee ??
                job.total,
            }))
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
          return send(200, page(jobs, url));
        }
        if (action === "analytics") {
          authorize("overview");
          const from = url.searchParams.get("from") || "0000-01-01";
          const to = url.searchParams.get("to") || "9999-12-31";
          if (
            ![from, to].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)) ||
            from > to
          )
            throw adminError("Invalid report dates.", 400);
          const reports = operationalReports(
            getState(),
            store.read(),
            accounts,
            partnerEngine.documents("partner_memberships"),
            from,
            to,
          );
          return send(200, {
            from,
            to,
            serviceRows: reports.serviceRows,
            ...(session.permissions.includes("operations")
              ? { partnerRows: reports.partnerRows }
              : {}),
            ...(session.permissions.includes("finance")
              ? {
                  revenueRows: reports.revenueRows,
                  fleetRows: reports.fleetRows,
                  financialSummary: reports.financialSummary,
                }
              : {}),
            ...(session.permissions.includes("customers")
              ? { customerRows: reports.customerRows }
              : {}),
          });
        }
        if (action === "alerts") {
          const rows = [];
          const add = (module, message, count) => {
            if (count > 0) rows.push({ module, message, count });
          };
          if (session.permissions.includes("partners"))
            add(
              "applications",
              "Partner applications awaiting review",
              rowsFor("applications").filter((app) => app.status === "SUBMITTED").length,
            );
          if (session.permissions.includes("support"))
            add(
              "support",
              "Open support requests",
              rowsFor("support").filter((ticket) => ticket.status === "OPEN").length,
            );
          if (session.permissions.includes("finance"))
            add(
              "settlements",
              "Financial requests awaiting review",
              finance
                .list()
                .filter(
                  (request) =>
                    request.status === "PENDING" && request.maker !== session.userId,
                ).length,
            );
          if (session.permissions.includes("operations"))
            add(
              "map",
              "Online partners without a fresh GPS fix",
              getState().drivers.filter(
                (driver) =>
                  driver.online &&
                  driver.approved &&
                  (!driver.location ||
                    driver.location.demo ||
                    Date.now() - driver.location.updatedAt > 120000),
              ).length,
            );
          return send(200, { rows });
        }
        if (action === "fleet/zones") {
          authorize("fleet");
          const data = store.read();
          const summaries = (zones) =>
            zones
              .filter((zone) => zone.enabled !== false && !zone.restricted)
              .map(({ id, name }) => ({ id: id || name, name }));
          return send(200, {
            TAXI_DRIVER: summaries(data.settings.zones),
            DELIVERY_RIDER: summaries(data.packageSettings.zones),
          });
        }
        if (action.startsWith("support/thread/"))
          return send(
            200,
            support.thread(
              { ...authorize("support"), kind: "staff" },
              action.slice("support/thread/".length),
            ),
          );
        if (
          action.startsWith("fleet-documents/") ||
          action.startsWith("catalog-images/")
        ) {
          const fleet = action.startsWith("fleet-documents/");
          authorize(fleet ? "fleet" : "vendors");
          const fileId = action.split("/")[1];
          const file = assets.read(fileId, fleet ? "FLEET_DOCUMENT" : "VENDOR_IMAGE");
          security.audit(session.userId, "ADMIN_ASSET_VIEWED", fileId);
          response.writeHead(200, {
            "Content-Type": file.mime,
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(file.bytes);
          return true;
        }
        if (action === "vendors/import-review") {
          authorize("vendors");
          const current = getState();
          return send(200, {
            ...importSummary(current),
            restaurants: current.vendors.filter((vendor) => vendor.importSource),
          });
        }
        if (action === "search") {
          const query = String(url.searchParams.get("q") || "")
            .trim()
            .toLowerCase()
            .slice(0, 100);
          if (query.length < 2) return send(200, { rows: [] });
          const matches = [];
          for (const resource of [
            "customers",
            "rides",
            "packages",
            "orders",
            "partners",
            "fleet",
            "vendors",
            "support",
          ]) {
            if (
              !security.rbac.can(
                session,
                resourcePermissions[resource] || ["unsupported"],
              )
            )
              continue;
            for (const row of security.rbac.scopeRows(
              resource,
              rowsFor(resource),
              session,
            )) {
              if (
                ![row.id, row.name, row.phone, row.number, row.subject].some((value) =>
                  String(value || "")
                    .toLowerCase()
                    .includes(query),
                )
              )
                continue;
              matches.push({
                resource,
                id: row.id || row.userId,
                name: row.name || row.subject || row.number || row.id,
                status: row.status,
              });
              if (matches.length >= 30) break;
            }
            if (matches.length >= 30) break;
          }
          return send(200, { rows: matches });
        }
        if (action === "reports") {
          const resource = url.searchParams.get("resource") || "ledger";
          if (
            ![
              "ledger",
              "rides",
              "packages",
              "orders",
              "customers",
              "partners",
              "wallets",
              "payments",
              "settlements",
              "vendor-settlements",
              "service-performance",
              "partner-performance",
              "revenue-breakdown",
              "fleet-performance",
              "customer-activity",
            ].includes(resource)
          )
            throw adminError("Invalid report.", 400);
          authorize(permissionFor[resource]);
          const from = url.searchParams.get("from") || "0000-01-01";
          const to = url.searchParams.get("to") || "9999-12-31";
          if (
            ![from, to].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)) ||
            from > to
          )
            throw adminError("Invalid report date range.", 400);
          const aggregate = [
            "vendor-settlements",
            "service-performance",
            "partner-performance",
            "revenue-breakdown",
            "fleet-performance",
            "customer-activity",
            "wallets",
          ].includes(resource);
          const filteredDates =
            url.searchParams.has("from") || url.searchParams.has("to");
          if (filteredDates && ["wallets", "vendor-settlements"].includes(resource))
            throw adminError(
              "This export is a current balance snapshot. Use financial analytics for date-filtered ledger reports.",
              400,
            );
          const rows = security.rbac
            .scopeRows(resource, rowsFor(resource, { from, to }), session)
            .filter((row) =>
              aggregate || !row.createdAt
                ? aggregate || !filteredDates
                : String(row.createdAt).slice(0, 10) >= from &&
                  String(row.createdAt).slice(0, 10) <= to,
            );
          const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(
            (key) =>
              ![
                "fields",
                "documents",
                "photos",
                "events",
                "legacyRecord",
                "compensationPolicy",
              ].includes(key),
          );
          const safe = (value) => {
            const text =
              value == null
                ? ""
                : typeof value === "object"
                  ? JSON.stringify(value)
                  : String(value);
            return /^[\s]*[=+@-]/.test(text) ? "'" + text : text;
          };
          security.audit(session.userId, "REPORT_EXPORTED", resource, {
            from,
            to,
            count: rows.length,
          });
          const xlsx = url.searchParams.get("format") === "xlsx";
          response.writeHead(200, {
            "Content-Type": xlsx
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="rushbox-${resource}.${xlsx ? "xlsx" : "csv"}"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          if (xlsx) {
            const workbook = new ExcelJS.Workbook();
            const sheet = workbook.addWorksheet(resource);
            sheet.addRow(columns);
            for (const row of rows) sheet.addRow(columns.map((key) => safe(row[key])));
            sheet.getRow(1).font = { bold: true };
            response.end(await workbook.xlsx.writeBuffer());
          } else {
            const quote = (value) => `"${safe(value).replaceAll('"', '""')}"`;
            response.end(
              "\uFEFF" +
                [columns, ...rows.map((row) => columns.map((key) => row[key]))]
                  .map((row) => row.map(quote).join(","))
                  .join("\r\n"),
            );
          }
          return true;
        }
        if (action.startsWith("photos/")) {
          authorize("operations");
          const image = photo(actor(session), action.slice(7));
          if (!image) throw adminError("Photo not found.", 404);
          security.audit(session.userId, "PACKAGE_PHOTO_VIEWED", action.slice(7));
          response.writeHead(200, {
            "Content-Type": image.mime,
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(image.content);
          return true;
        }
        if (action === "socket-ticket") {
          if (
            !session.permissions.some((permission) =>
              ["operations", "support"].includes(permission),
            )
          )
            throw adminError("Live admin updates are unavailable to this role.");
          for (const [ticket, grant] of tickets)
            if (grant.expiresAt < Date.now()) tickets.delete(ticket);
          const ticket = randomBytes(32).toString("hex");
          tickets.set(ticket, { token, expiresAt: Date.now() + 15000 });
          return send(200, {
            ticket,
            url:
              process.env.ADMIN_SOCKET_URL ||
              (adminOrigin.protocol === "http:"
                ? adminOrigin.origin
                : `${clientInfo(request).secure ? "https" : "http"}://${request.headers.host}`),
          });
        }
        if (action === "overview") {
          authorize("overview");
          const data = store.read();
          const state = getState();
          const jobs = [
            ...data.rides.map((job) => ({ ...job, type: "taxi" })),
            ...data.packages.map((job) => ({ ...job, type: "package" })),
            ...state.orders,
          ].filter((job) => security.rbac.serviceAllowed(session, job.type));
          const liveRides = data.rides.filter(
            (job) => !["TRIP_COMPLETED", "CANCELLED"].includes(job.status),
          );
          const livePackages = data.packages.filter((job) => !packageClosed(job));
          const liveOrders = state.orders.filter(
            (job) => !["completed", "cancelled"].includes(job.status),
          );
          const active = [...liveRides, ...livePackages, ...liveOrders];
          const members = partnerEngine.documents("partner_memberships");
          const metrics = {
            "Registered customers": accounts.filter(
              (account) => account.role === "customer",
            ).length,
            "Taxi drivers": members.filter((member) =>
              member.services.includes("TAXI_DRIVER"),
            ).length,
            "Delivery riders": members.filter((member) =>
              member.services.includes("DELIVERY_RIDER"),
            ).length,
            "Online partners": state.drivers.filter(
              (driver) => driver.online && driver.approved && !driver.suspended,
            ).length,
            "Company fleet members": members.filter(
              (member) => member.category === "COMPANY_FLEET",
            ).length,
            "Independent partners": members.filter(
              (member) => member.category === "INDEPENDENT_PARTNER",
            ).length,
            Vendors: state.vendors.length,
            "Pending applications": partnerEngine
              .documents("partner_applications")
              .filter((app) => app.status === "SUBMITTED").length,
            "Active jobs": active.length,
            "Active customers (30 days)": new Set(
              jobs
                .filter((job) => Date.parse(job.createdAt) > Date.now() - 30 * 86400000)
                .map((job) => job.customerId),
            ).size,
            "Active taxi trips": liveRides.length,
            "Active package deliveries": livePackages.length,
            "Active food deliveries": liveOrders.filter((job) => job.type === "food")
              .length,
            "New requests": jobs.filter((job) =>
              ["placed", "SEARCHING_DRIVER", "SEARCHING_RIDER"].includes(job.status),
            ).length,
            "Pending support tickets": rowsFor("support").filter(
              (ticket) => ticket.status !== "RESOLVED",
            ).length,
            "Completed jobs": jobs.filter((job) =>
              ["TRIP_COMPLETED", "DELIVERED", "completed"].includes(job.status),
            ).length,
            "Cancelled jobs": jobs.filter((job) =>
              ["CANCELLED", "cancelled"].includes(job.status),
            ).length,
          };
          if (session.permissions.includes("finance")) {
            const sum = (kinds) =>
              data.ledger
                .filter((entry) => kinds.includes(entry.kind))
                .reduce((total, entry) => total + entry.amount, 0);
            metrics["Recorded service receipts (NGN)"] = sum([
              "wallet_capture",
              "cash_collected",
            ]);
            metrics["Gross fulfilled service value (NGN)"] = sum(["gross_booking_value"]);
            metrics["Accrued platform revenue (NGN)"] = sum(["platform_revenue"]);
            metrics["Posted vehicle costs (NGN)"] = sum(["company_operating_cost"]);
            metrics["Vendor payables (NGN)"] =
              sum(["vendor_earning"]) - sum(["vendor_payout"]);
            metrics["Wallet funds available (NGN)"] = accounts.reduce(
              (sum, account) => sum + walletBalance(data, account.id),
              0,
            );
            metrics["Partner payables (NGN)"] = members.reduce(
              (sum, member) => sum + payoutAvailable(data.ledger, member.driverId),
              0,
            );
            metrics["Cash remittances due (NGN)"] =
              sum(["commission_receivable", "company_cash_receivable"]) -
              sum(["commission_settled", "company_cash_settled"]);
            if (financialRuntime?.active()) {
              const balances = financialLedger.trialBalance();
              const amount = (kinds) =>
                balances
                  .filter((row) => kinds.includes(row.kind))
                  .reduce(
                    (total, row) =>
                      total +
                      (row.normal_side === "DEBIT"
                        ? row.debitKobo - row.creditKobo
                        : row.creditKobo - row.debitKobo),
                    0,
                  ) / 100;
              metrics["Accrued platform revenue (NGN)"] = amount([
                "PLATFORM_REVENUE",
                "SUBSCRIPTION_REVENUE",
              ]);
              metrics["Vendor payables (NGN)"] = amount([
                "RESTAURANT_AVAILABLE",
                "RESTAURANT_PENDING",
              ]);
              metrics["Wallet funds available (NGN)"] = amount(["CUSTOMER_WALLET"]);
              metrics["Partner payables (NGN)"] = amount([
                "DRIVER_AVAILABLE",
                "RIDER_AVAILABLE",
                "DRIVER_PENDING",
                "RIDER_PENDING",
              ]);
              metrics["Cash remittances due (NGN)"] = amount(["CASH_CHARGE_RECEIVABLE"]);
              metrics["Reserved withdrawals (NGN)"] = amount(["WITHDRAWAL_RESERVED"]);
              metrics["Subscription receivables (NGN)"] = amount([
                "SUBSCRIPTION_RECEIVABLE",
              ]);
            }
          }
          const period = ["day", "week", "month"].includes(url.searchParams.get("period"))
            ? url.searchParams.get("period")
            : "day";
          const count = period === "day" ? 14 : 12;
          const series = Array.from({ length: count }, (_, index) => {
            const end = new Date();
            end.setUTCHours(0, 0, 0, 0);
            if (period === "month") {
              end.setUTCDate(1);
              end.setUTCMonth(end.getUTCMonth() - (count - 1 - index));
            } else
              end.setUTCDate(
                end.getUTCDate() - (count - 1 - index) * (period === "week" ? 7 : 1),
              );
            const start = new Date(end);
            if (period === "month") end.setUTCMonth(end.getUTCMonth() + 1);
            else end.setUTCDate(end.getUTCDate() + (period === "week" ? 7 : 1));
            return {
              date: start.toISOString().slice(0, 10),
              jobs: jobs.filter(
                (job) =>
                  Date.parse(job.createdAt) >= start.getTime() &&
                  Date.parse(job.createdAt) < end.getTime(),
              ).length,
            };
          });
          return send(200, {
            metrics,
            series,
            period,
            alerts: [
              "Payment gateway and push notifications are not configured.",
              "Local deployment: public hosting is not configured.",
            ],
            recent: [...jobs]
              .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
              .slice(0, 6)
              .map(({ id, status, type, createdAt }) => ({
                id,
                status,
                type,
                createdAt,
              })),
          });
        }
        if (action === "map") {
          authorize("operations");
          const state = getState();
          const liveRides = rowsFor("rides").filter(
            (ride) => !["TRIP_COMPLETED", "CANCELLED"].includes(ride.status),
          );
          const livePackages = rowsFor("packages").filter(
            (delivery) => !packageClosed(delivery),
          );
          const liveOrders = rowsFor("orders").filter(
            (order) => !["completed", "cancelled"].includes(order.status),
          );
          const activeJob = (id) =>
            [...liveRides, ...livePackages, ...liveOrders].find(
              (job) => job.driverId === id || job.riderId === id,
            );
          return send(200, {
            statuses: state.drivers
              .filter((driver) => driver.approved || driver.userId)
              .map((driver) => ({
                id: driver.id,
                name: driver.name,
                vehicle: driver.vehicle,
                role: driver.role,
                online: driver.online,
                category: driver.fleetProfile?.category || "INDEPENDENT_PARTNER",
                busy: Boolean(activeJob(driver.id)),
              })),
            drivers: state.drivers
              .filter(
                (driver) =>
                  driver.online &&
                  driver.approved &&
                  !driver.suspended &&
                  !driver.location?.demo &&
                  driver.location &&
                  Date.now() - driver.location.updatedAt < 120000,
              )
              .map(({ id, name, vehicle, role, location, fleetProfile }) => ({
                id,
                name,
                vehicle,
                role,
                location,
                fleetProfile,
                busy: Boolean(activeJob(id)),
                activeJob: activeJob(id),
              })),
            rides: liveRides,
            packages: livePackages,
            orders: liveOrders,
          });
        }
        if (action.startsWith("documents/")) {
          authorize("partners");
          const document = partnerEngine.document(actor(session), action.slice(10));
          if (!document) throw adminError("Document not found", 404);
          security.audit(session.userId, "DOCUMENT_VIEWED", action.slice(10));
          response.writeHead(200, {
            "Content-Type": document.mime,
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "X-Content-Type-Options": "nosniff",
          });
          response.end(document.bytes);
          return true;
        }
        authorize(permissionFor[action] || "unavailable");
        let rows = security.rbac.scopeRows(action, rowsFor(action), session);
        if (
          action === "support" &&
          !session.permissions.includes("support.disputes.manage")
        )
          rows = rows.map((ticket) =>
            ticket.assignee && ticket.assignee !== session.userId
              ? {
                  id: ticket.id,
                  status: ticket.status,
                  priority: ticket.priority,
                  assignee: ticket.assignee,
                  message: "Assigned to another support administrator",
                  createdAt: ticket.createdAt,
                }
              : ticket,
          );
        return send(200, page(rows, url));
      }
      if (request.method !== "POST") throw adminError("Method not allowed", 405);
      if (action === "logout") {
        security.logout(token);
        response.setHeader("Set-Cookie", cookie("", request, 0));
        return send(200, { success: true });
      }
      let result;
      if (action === "finance-v2/pricing") {
        const staff = authorize("finance");
        result = await enqueueAuthorized("finance", () =>
          financialPricing.publish(staff.userId, body),
        );
      } else if (action === "finance-v2/funding-refund") {
        const staff = authorize("finance");
        result = await payments.refundFunding(staff.userId, body);
      } else if (action.startsWith("finance-v2/")) {
        const staff = authorize("finance");
        result = await enqueueAuthorized("finance", async () => {
          const journeyCommit = (operation) =>
            store.transaction((financial) => {
              const result = operation(financial);
              financialRuntime.syncBookings(financial);
              return result;
            });
          const operation = action.slice("finance-v2/".length);
          if (operation === "paystack-transfer")
            return (financialRuntime.treasury || financialRuntime.transfers).send(
              staff.userId,
              body.id,
              body.reason,
            );
          if (operation === "paystack-transfer-check")
            return financialRuntime.transfers.reconcile(body.id);
          if (operation === "paystack-transfer-otp") {
            const row = financialRuntime.get("withdrawals", body.id);
            if (financialRuntime.treasury)
              financialRuntime.treasury.requireAvailable(
                financialRuntime.get("banks", row?.bankId),
              );
            return financialRuntime.transfers.finalize(
              staff.userId,
              body.id,
              body.otp,
              body.reason,
            );
          }
          if (operation === "activation-propose")
            return financialRuntime.proposeActivation(staff.userId, body);
          if (operation === "activation-approve")
            return financialRuntime.approveActivation(staff.userId, body);
          if (operation.startsWith("pt-")) {
            const treasury = financialRuntime.treasury;
            if (operation === "pt-sync")
              return treasury.serial(() => treasury.synchronize(body));
            if (operation === "pt-policy") {
              security.rbac.requireSuper(staff);
              return treasury.configure(staff.userId, body);
            }
            if (operation === "pt-account") {
              security.rbac.requireSuper(staff);
              return treasury.saveAccount(staff.userId, body);
            }
            if (operation === "pt-funding")
              return treasury.recordFunding(staff.userId, body);
            if (operation === "pt-settlement-confirm")
              return treasury.confirmSettlement(staff.userId, body);
            if (operation === "pt-bulk") {
              if (security.rbac.setting("approval-policy")?.enabled)
                throw adminError(
                  "Use individually authorized payouts when dual approval is enabled.",
                  409,
                );
              return treasury.bulk(staff.userId, body);
            }
          }
          financialRuntime.requireActive();
          if (operation === "wallet-adjustment") {
            if (
              !accounts.some(
                (account) => account.id === body.ownerId && account.role !== "admin",
              ) ||
              !["CREDIT", "DEBIT"].includes(body.direction) ||
              !Number.isSafeInteger(body.amountKobo) ||
              body.amountKobo <= 0 ||
              body.amountKobo > 100000000 ||
              !/^[A-Za-z0-9-]{8,80}$/.test(body.requestId || "") ||
              typeof body.reason !== "string" ||
              body.reason.trim().length < 10 ||
              typeof body.evidenceReference !== "string" ||
              body.evidenceReference.trim().length < 10
            )
              throw adminError(
                "Select an existing customer, a valid amount up to ₦1,000,000, a unique request reference and documented evidence/reason.",
                400,
              );
            return financialLedger.atomic(() => {
              const reference = "admin-wallet-adjustment:" + body.requestId;
              if (
                body.direction === "DEBIT" &&
                !db
                  .prepare(
                    "SELECT id FROM finance_journals WHERE environment=? AND reference=?",
                  )
                  .get(financialLedger.environment, reference) &&
                financialLedger.balance("CUSTOMER_WALLET", body.ownerId) < body.amountKobo
              )
                throw adminError("Adjustment exceeds available wallet funds.", 409);
              const journal = financialLedger.post(
                reference,
                [
                  {
                    kind: "CUSTOMER_WALLET",
                    owner: body.ownerId,
                    [body.direction === "CREDIT" ? "creditKobo" : "debitKobo"]:
                      body.amountKobo,
                  },
                  {
                    kind: "RECONCILIATION_SUSPENSE",
                    owner: "admin-adjustments",
                    [body.direction === "CREDIT" ? "debitKobo" : "creditKobo"]:
                      body.amountKobo,
                  },
                ],
                {
                  ownerId: body.ownerId,
                  direction: body.direction,
                  amountKobo: body.amountKobo,
                  evidenceReference: body.evidenceReference.trim(),
                  reason: body.reason.trim(),
                },
              );
              financialLedger.audit(
                staff.userId,
                "MANUAL_WALLET_ADJUSTMENT",
                reference,
                null,
                {
                  ownerId: body.ownerId,
                  direction: body.direction,
                  amountKobo: body.amountKobo,
                },
                body.reason.trim(),
              );
              return {
                id: journal,
                reference,
                status: "POSTED",
                amountKobo: body.amountKobo,
              };
            });
          }
          if (operation === "bank-save")
            return financeBanks.adminSave(staff.userId, body);
          if (operation === "company-compensation")
            return financialRuntime.companyCompensation(staff.userId, body);
          if (operation === "budget-reconcile")
            return financialRuntime.reconcileBudget(staff.userId, body);
          if (operation === "shopping-finance")
            return financialRuntime.errandBudgets.admin(staff.userId, body);
          if (operation === "shopping-receipt")
            return financialRuntime.errandBudgets.readReceipt(
              { id: staff.userId, role: "admin", adminPortal: true },
              body.id,
            );
          if (operation === "service-arrival-exception")
            return financialRuntime.servicePayments.exception(
              { id: staff.userId, role: "admin" },
              body,
              journeyCommit,
            );
          if (operation === "unpaid-taxi-writeoff")
            return financialRuntime.servicePayments.writeOff(
              { id: staff.userId, role: "admin" },
              body,
              journeyCommit,
            );
          if (operation === "dispute-resolve")
            return financeBanks.resolveDispute(staff.userId, body);
          if (operation === "refund-authorize")
            return financialRuntime.authorizeRefund(staff.userId, body);
          if (operation === "bank-approve")
            return financeBanks.approve(staff.userId, body);
          if (operation === "bank-details")
            return financeBanks.details(staff.userId, body.id, body.reason);
          if (operation === "evidence-upload")
            return financeBanks.evidence(staff.userId, body);
          if (operation === "evidence-read")
            return financeBanks.proof(staff.userId, body.id, body.reason);
          if (operation === "withdrawal-review")
            return financeBanks.reviewWithdrawal(staff.userId, body);
          if (operation === "subscription-review")
            return financialRuntime.subscriptions.review(staff.userId, body.id, body);
          if (operation === "cash-reconcile")
            return financialRuntime.reconcileCash(staff.userId, body.id, body);
          if (operation === "restaurant-withdraw") {
            const bank = financialRuntime.get("banks", body.bankId);
            if (!getState().vendors.some((row) => row.id === body.ownerId))
              throw adminError("Restaurant not found", 404);
            const withdrawal = financialRuntime.reserveWithdrawal(
              body.ownerId,
              "RESTAURANT_AVAILABLE",
              body,
              bank,
            );
            financialRuntime.save("withdrawals", {
              ...withdrawal,
              createdBy: staff.userId,
            });
            financialLedger.audit(
              staff.userId,
              "RESTAURANT_SETTLEMENT_REQUESTED",
              withdrawal.id,
              null,
              withdrawal,
              body.reason,
            );
            return withdrawal;
          }
          throw adminError("Unknown finance operation", 404);
        });
      } else if (action === "support/message") {
        result = await enqueueAuthorized("support", () =>
          support.message({ ...authorize("support"), kind: "staff" }, body),
        );
      } else if (action === "support/call-token") {
        result = await support.callToken(
          {
            ...authorize("support"),
            kind: "staff",
            sessionValid: () =>
              Boolean(security.session(token)?.permissions.includes("support")),
          },
          body,
        );
      } else if (
        ["payments/reconcile", "payments/refund", "payments/refund-check"].includes(
          action,
        )
      ) {
        const staff = authorize("finance");
        const record = payments?.get(body.id);
        if (!record) throw adminError("Payment not found", 404);
        const customer = { id: record.customerId };
        result =
          action === "payments/reconcile"
            ? await payments.reconcileFees(customer, record.id)
            : action === "payments/refund"
              ? await payments.refund(customer, record.id)
              : await payments.reconcileRefund(customer, record.id);
        security.audit(staff.userId, "Payment operation", record.id);
      } else if (["finance/request", "finance/review"].includes(action)) {
        if (financialRuntime?.active())
          throw adminError("Use Finance & Revenue for new operations after cutover", 409);
        authorize("finance");
        result = await enqueue(() =>
          action.endsWith("request")
            ? finance.request(authorize("finance"), body)
            : finance.decide(authorize("finance"), body),
        );
      } else if (action === "cash/reconcile") {
        authorize("finance");
        if (
          !["rides", "packages"].includes(body.service) ||
          typeof body.reason !== "string" ||
          body.reason.trim().length < 5
        )
          throw adminError(
            "Select a cash job and record a reconciliation reference.",
            400,
          );
        const engine = body.service === "rides" ? rideEngine : packageEngine;
        result = await engine.action(
          actor(session),
          { id: body.id, action: "reconcile-cash", reason: body.reason },
          () => {
            authorize("finance");
            return true;
          },
        );
      } else if (action === "dispatch/recommendations") {
        authorize("dispatch");
        const financial = store.read();
        if (body.service === "rides") {
          const ride = financial.rides.find((ride) => ride.id === body.id);
          if (!ride) throw adminError("Ride not found.", 404);
          result = (
            await rideEngine.ranked(financial, ride.pickup, ride.category, [], ride.id)
          ).map(({ driver, route }) => ({
            id: driver.id,
            name: driver.name,
            vehicle: driver.vehicle,
            route,
          }));
        } else if (body.service === "packages") {
          const delivery = financial.packages.find((delivery) => delivery.id === body.id);
          if (!delivery) throw adminError("Package not found.", 404);
          result = (
            await packageEngine.ranked(
              financial,
              delivery.pickup,
              delivery.package,
              [],
              delivery.id,
              delivery.destination,
            )
          ).map(({ rider, route }) => ({
            id: rider.id,
            name: rider.name,
            vehicle: rider.vehicle,
            route,
          }));
        } else {
          const order = getState().orders.find((order) => order.id === body.id);
          if (!order) throw adminError("Order not found.", 404);
          result = await deliveryRecommendations(
            getState(),
            financial,
            order,
            order.pickupCoordinates || body.pickup,
          );
        }
      } else if (action === "orders/action") {
        const orderPermission = ["vendor-accept", "preparing", "ready"].includes(
          body.action,
        )
          ? "vendors"
          : "dispatch";
        authorize(orderPermission);
        if (typeof body.reason !== "string" || body.reason.trim().length < 5)
          throw adminError("Record an operational reason.", 400);
        const order = getState().orders.find((order) => order.id === body.id);
        if (!order) throw adminError("Order not found.", 404);
        let pickup;
        if (body.action === "assign") {
          pickup = coordinates(order.pickupCoordinates || body.pickup);
          const candidates = await deliveryRecommendations(
            getState(),
            store.read(),
            order,
            pickup,
          );
          if (!candidates.some((candidate) => candidate.id === body.driverId))
            throw adminError(
              "Partner is unavailable or has no verified road route to pickup.",
              400,
            );
        } else if (
          !["cancel", "vendor-accept", "preparing", "ready"].includes(body.action)
        )
          throw adminError("Unsupported order operation.", 400);
        result = await enqueueAuthorized(orderPermission, async () => {
          authorize(orderPermission);
          const state = getState();
          const next = structuredClone(state);
          const job = next.orders.find((order) => order.id === body.id);
          if (body.action !== "cancel") financialRuntime?.requireFulfillmentPayment(job);
          if (body.action === "assign") {
            if (
              financialRuntime &&
              !financialRuntime.canReceive(
                next.drivers.find((row) => row.id === body.driverId) || {},
                job.type,
              )
            )
              throw adminError("Partner subscription does not permit new jobs", 409);
            const financial = store.read();
            if (
              financial.rides.some(
                (ride) =>
                  ride.driverId === body.driverId &&
                  !["TRIP_COMPLETED", "CANCELLED"].includes(ride.status),
              ) ||
              financial.packages.some(
                (delivery) =>
                  delivery.riderId === body.driverId && !packageClosed(delivery),
              )
            )
              throw adminError("Partner is busy on another service.", 409);
            job.pickupCoordinates = pickup;
            command(
              next,
              ["placed", "searching"].includes(job.status)
                ? "assign"
                : "reassign-delivery",
              { id: job.id, driverId: body.driverId },
            );
          } else if (body.action === "cancel") {
            if (
              !["placed", "searching", "assigned", "accepted", "at_pickup"].includes(
                job.status,
              )
            )
              throw adminError("Only uncollected orders can be cancelled.", 400);
            job.status = "cancelled";
            job.driverId = null;
          } else {
            if (
              job.type !== "food" ||
              ["completed", "cancelled", "in_progress"].includes(job.status)
            )
              throw adminError("This food order cannot change preparation status.", 400);
            const stages = {
              "vendor-accept": [undefined, "PENDING"],
              preparing: ["ACCEPTED"],
              ready: ["PREPARING"],
            };
            if (!stages[body.action].includes(job.vendorStatus))
              throw adminError("Invalid vendor preparation transition.", 400);
            job.vendorStatus = {
              "vendor-accept": "ACCEPTED",
              preparing: "PREPARING",
              ready: "READY",
            }[body.action];
          }
          job.events.push({
            status: job.status,
            action: body.action,
            reason: body.reason,
            actor: session.userId,
            at: new Date().toISOString(),
          });
          if (financialRuntime?.active())
            store.transaction((financial) => {
              financialRuntime.syncBookings(financial, next);
              for (const order of next.orders.filter(
                (row) => row.financeSnapshot && row.paymentId,
              ))
                db.prepare(
                  "INSERT INTO payment_order_outbox VALUES (?,?,?) ON CONFLICT(payment_id) DO UPDATE SET document=excluded.document",
                ).run(order.paymentId, order.id, JSON.stringify(order));
            });
          await persist(next);
          state.orders = next.orders;
          return { success: true };
        });
      } else if (["rides/action", "packages/action"].includes(action)) {
        const permitted = {
          assign: "dispatch",
          cancel: "dispatch",
          resolve: "support",
          "resolve-dispute": "support",
          "resolve-return": "support",
          "approve-proof": "support",
          "reconcile-cash": "finance",
        };
        authorize(permitted[body.action] || "unavailable");
        if (typeof body.reason !== "string" || body.reason.trim().length < 5)
          throw adminError("Record a reason of at least five characters.", 400);
        const engine = action.startsWith("rides") ? rideEngine : packageEngine;
        result = await engine.action(actor(session), body, () =>
          Boolean(authorize(permitted[body.action] || "unavailable")),
        );
      } else if (action.startsWith("partners/")) {
        const operation = action.slice(9);
        const permissions = {
          review: "partners",
          member: "fleet",
          vehicle: "fleet",
          invite: "fleet",
          support: "support",
          capacity: "fleet",
          settings: "fleet",
        };
        authorize(permissions[operation] || "unavailable");
        result = await enqueue(async () => {
          if (operation === "support")
            support.authorize({ ...authorize("support"), kind: "staff" }, body.id, true);
          const value = partnerEngine.handle(
            actor(authorize(permissions[operation] || "unavailable")),
            operation,
            body,
          );
          partnerEngine.project(getState());
          await persist(getState());
          return value;
        });
      } else if (action === "fleet/document") {
        authorize("fleet");
        const vehicle = rowsFor("fleet").find((vehicle) => vehicle.id === body.vehicleId);
        if (!vehicle) throw adminError("Vehicle not found.", 404);
        if (
          !["REGISTRATION", "INSURANCE", "ROADWORTHINESS"].includes(body.purpose) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(body.expiresAt || "") ||
          !Number.isFinite(Date.parse(body.expiresAt))
        )
          throw adminError("Choose a document type and valid expiry date.", 400);
        result = await enqueueAuthorized("fleet", () =>
          partnerEngine.transaction(() => {
            const document = assets.save("FLEET_DOCUMENT", vehicle.id, body.dataUrl, {
              purpose: body.purpose,
              expiresAt: body.expiresAt,
              actor: session.userId,
            });
            vehicle.documents = [...(vehicle.documents || []), document];
            db.prepare("UPDATE fleet_vehicles SET document=? WHERE id=?").run(
              JSON.stringify(vehicle),
              vehicle.id,
            );
            return document;
          }),
        );
      } else if (action === "fleet/maintenance") {
        authorize("fleet");
        if (
          !["ACTIVE", "MAINTENANCE", "INACTIVE"].includes(body.status) ||
          typeof body.reason !== "string" ||
          body.reason.trim().length < 5
        )
          throw adminError("Choose an operational status and record a reason.", 400);
        if (
          body.nextServiceAt &&
          (!/^\d{4}-\d{2}-\d{2}$/.test(body.nextServiceAt) ||
            !Number.isFinite(Date.parse(body.nextServiceAt)))
        )
          throw adminError("Invalid next service date.", 400);
        result = await enqueueAuthorized("fleet", async () => {
          const vehicle = rowsFor("fleet").find((vehicle) => vehicle.id === body.id);
          if (!vehicle) throw adminError("Vehicle not found.", 404);
          const members = rowsFor("partners").filter(
            (member) =>
              member.vehicleId === vehicle.id ||
              Object.values(member.vehiclesByService || {}).includes(vehicle.id),
          );
          if (members.some((member) => partnerEngine.busy(member.driverId)))
            throw adminError(
              "Resolve assigned partners' active jobs before changing vehicle status.",
              409,
            );
          vehicle.status = body.status;
          vehicle.nextServiceAt = body.nextServiceAt || null;
          vehicle.maintenance = [
            ...(vehicle.maintenance || []),
            {
              id: randomUUID(),
              status: body.status,
              reason: body.reason.trim().slice(0, 1000),
              actor: session.userId,
              createdAt: new Date().toISOString(),
            },
          ];
          db.prepare("UPDATE fleet_vehicles SET document=? WHERE id=?").run(
            JSON.stringify(vehicle),
            vehicle.id,
          );
          partnerEngine.project(getState());
          await persist(getState());
          return vehicle;
        });
      } else if (action === "vendors/image") {
        authorize("vendors");
        result = await enqueueAuthorized("vendors", async () => {
          const next = structuredClone(getState());
          const vendor = next.vendors.find((vendor) => vendor.id === body.vendorId);
          const product = vendor?.items.find((product) => product.id === body.productId);
          if (!product) throw adminError("Menu product not found.", 404);
          validateCatalogImage(body.dataUrl);
          const image = assets.save("VENDOR_IMAGE", product.id, body.dataUrl, {
            actor: session.userId,
          });
          product.imageId = image.id;
          delete product.thumbnailId;
          delete product.imageAttribution;
          product.imageStatus = "MANUAL_UPLOAD";
          await persist(next);
          getState().vendors = next.vendors;
          return image;
        });
      } else if (action === "support/update") {
        authorize("support");
        const ticket = rowsFor("support").find((ticket) => ticket.id === body.id);
        if (!ticket) throw adminError("Support ticket not found.", 404);
        if (
          !session.permissions.includes("support.disputes.manage") &&
          ((ticket.assignee && ticket.assignee !== session.userId) ||
            body.assignee !== session.userId)
        )
          throw adminError(
            "Only support managers can reassign another administrator's tickets.",
          );
        if (!["LOW", "NORMAL", "HIGH", "URGENT"].includes(body.priority))
          throw adminError("Invalid ticket priority.", 400);
        if (body.assignee) {
          const assignee = security.staff(body.assignee);
          if (
            !assignee?.active ||
            !security.rbac
              .effective(assignee.userId)
              .permissions.includes("support.respond")
          )
            throw adminError("Select active support staff.", 400);
        }
        if (body.note && (typeof body.note !== "string" || body.note.length > 1000))
          throw adminError("Internal notes must be at most 1000 characters.", 400);
        result = {
          id: ticket.id,
          assignee: body.assignee || null,
          priority: body.priority,
          notes: [
            ...(ticket.notes || []),
            ...(body.note
              ? [
                  {
                    id: randomUUID(),
                    text: body.note,
                    actor: session.userId,
                    createdAt: new Date().toISOString(),
                  },
                ]
              : []),
          ],
        };
        save("support-metadata", result);
      } else if (action === "customers/status") {
        authorize("customers");
        if (
          !["ACTIVE", "SUSPENDED"].includes(body.status) ||
          !accounts.some(
            (account) => account.id === body.id && account.role === "customer",
          )
        )
          throw adminError("Select a customer and valid status.", 400);
        if (typeof body.reason !== "string" || body.reason.trim().length < 5)
          throw adminError("Record a reason.", 400);
        result = await enqueueAuthorized("customers", async () => {
          if (security.staff(body.id)?.active)
            throw adminError("Manage staff access through Team & access.");
          const member = partnerEngine.membership(body.id);
          if (
            body.status === "SUSPENDED" &&
            member &&
            partnerEngine.busy(member.driverId)
          )
            throw adminError(
              "Resolve or reassign this partner's active jobs before suspending the account.",
              409,
            );
          const record = {
            id: body.id,
            status: body.status,
            reason: body.reason,
            actor: session.userId,
            updatedAt: new Date().toISOString(),
          };
          if (member && body.status === "SUSPENDED") {
            const driver = getState().drivers.find(
              (driver) => driver.id === member.driverId,
            );
            if (driver) {
              driver.online = false;
              driver.location = null;
            }
            await persist(getState());
          }
          save("customer-status", record);
          return record;
        });
      } else if (action === "vendors/promotion") {
        authorize("vendors");
        result = await enqueueAuthorized("vendors", async () => {
          const next = structuredClone(getState());
          next.businessProfile ||= {};
          const promotion = {
            enabled: body.enabled === true,
            title: String(body.title || "").slice(0, 100),
            subtitle: String(body.subtitle || "").slice(0, 180),
          };
          if (body.image) {
            validateCatalogImage(body.image);
            promotion.imageId = assets.save(
              "VENDOR_IMAGE",
              "food-promotion",
              body.image,
              { actor: session.userId },
            ).id;
          } else if (next.businessProfile.foodPromotion?.imageId) {
            promotion.imageId = next.businessProfile.foodPromotion.imageId;
          }
          next.businessProfile.foodPromotion = promotion;
          await persist(next);
          getState().businessProfile = next.businessProfile;
          return promotion;
        });
      } else if (action === "vendors/save") {
        authorize("vendors");
        const existingVendor = getState().vendors.find((vendor) => vendor.id === body.id);
        // Restaurants in the review workflow keep their status unless the request
        // names one; restaurants without a status keep their original live rules.
        const workflowVendor = Boolean(
          existingVendor
            ? existingVendor.importSource || existingVendor.status
            : body.status !== undefined,
        );
        if (
          workflowVendor &&
          !existingVendor?.importSource &&
          body.status !== undefined &&
          body.status !== (existingVendor ? publicationStatus(existingVendor) : "DRAFT")
        )
          throw adminError(
            "Use the publication controls to change this restaurant's status.",
            400,
          );
        const targetStatus =
          body.status ?? (existingVendor ? publicationStatus(existingVendor) : undefined);
        const importedDraft = workflowVendor && targetStatus !== "PUBLISHED";
        if (
          typeof body.name !== "string" ||
          body.name.trim().length < 2 ||
          body.name.length > 100 ||
          typeof body.category !== "string" ||
          body.category.length > 80 ||
          !body.category.trim() ||
          typeof body.address !== "string" ||
          (!importedDraft && body.address.trim().length < 3) ||
          body.address.length > 300
        )
          throw adminError("Enter a vendor name and category.", 400);
        if (
          !(importedDraft && body.eta === null) &&
          (!Number.isFinite(body.eta) || body.eta < 1 || body.eta > 240)
        )
          throw adminError("Preparation time must be 1–240 minutes.", 400);
        result = await enqueueAuthorized("vendors", async () => {
          const state = getState();
          const previous = state.vendors.find((vendor) => vendor.id === body.id);
          if (body.id && !previous) throw adminError("Vendor not found.", 404);
          const record = {
            ...(previous || { id: randomUUID(), items: [], icon: "🍽️" }),
            name: body.name.trim(),
            category: body.category.trim(),
            address: String(body.address || "").slice(0, 300),
            active:
              body.active === undefined
                ? previous?.active !== false
                : body.active !== false,
            eta: body.eta,
          };
          if (!previous) record.createdAt = new Date().toISOString();
          if (!previous && workflowVendor && !record.importSource) {
            record.status = "DRAFT";
            record.active = true;
          }
          if (body.ownerUserId !== undefined) {
            const ownerId = String(body.ownerUserId).trim();
            if (ownerId) {
              const owner = accounts.find((item) => item.id === ownerId);
              if (
                !owner?.phoneVerified ||
                (phoneVerification &&
                  owner.phoneVerificationMode !== phoneVerification.config.mode)
              )
                throw adminError(
                  "The restaurant partner must verify their account phone before registration.",
                  400,
                );
            }
            record.ownerUserId = ownerId || null;
          }
          if (body.commissionRate !== undefined) {
            if (
              !Number.isFinite(body.commissionRate) ||
              body.commissionRate < 0 ||
              body.commissionRate > 0.5
            )
              throw adminError("Vendor commission must be between 0 and 50%.", 400);
            record.commissionRate = body.commissionRate;
          }
          if (body.deliveryPricing) {
            for (const key of ["base", "perKm", "service"])
              if (
                body.deliveryPricing[key] !== undefined &&
                (!Number.isSafeInteger(body.deliveryPricing[key]) ||
                  body.deliveryPricing[key] < 0 ||
                  body.deliveryPricing[key] > 100000)
              )
                throw adminError("Invalid vendor delivery pricing.", 400);
            record.deliveryPricing = {
              ...record.deliveryPricing,
              ...body.deliveryPricing,
            };
          }
          if (body.location) record.location = coordinates(body.location);
          if (body.hours) {
            if (
              !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.hours.open) ||
              !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.hours.close) ||
              !Array.isArray(body.hours.days) ||
              !body.hours.days.length ||
              body.hours.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
            )
              throw adminError("Enter valid opening hours and weekdays.", 400);
            record.hours = {
              enabled: body.hours.enabled === true,
              open: body.hours.open,
              close: body.hours.close,
              days: [...new Set(body.hours.days)],
            };
          }
          const next = structuredClone(state);
          const profileBody = { ...body };
          if (body.coverImage === null) {
            delete record.coverImageId;
            delete profileBody.coverImage;
          }
          restaurantProfile(record, profileBody, assets, session.userId, importedDraft);
          if (
            !previous &&
            next.vendors.some((vendor) => normalName(vendor.name) === normalName(record.name))
          )
            throw adminError("A restaurant with this name already exists.", 409);
          const publishedIncomplete =
            record.status === "PUBLISHED" &&
            (!record.profileImageId || !locationConfirmed(record) || record.identityReview);
          if (record.status && !record.importSource) {
            if (publishedIncomplete)
              throw adminError(
                "Published restaurants need a logo, an address and a map location.",
                400,
              );
            record.updatedAt = new Date().toISOString();
          }
          if (record.importSource && body.status === undefined) {
            if (publishedIncomplete)
              throw adminError(
                "Published restaurants need a logo, an address and a map location.",
                400,
              );
            if (
              next.vendors.some(
                (vendor) =>
                  vendor.id !== record.id &&
                  normalName(vendor.name) === normalName(record.name),
              )
            )
              throw adminError("Restaurant name already exists.", 409);
            if (body.identityConfirmed === true) {
              if (/^unidentified\b/i.test(record.name))
                throw adminError(
                  "Enter the confirmed restaurant name before confirming its identity.",
                  400,
                );
              record.identityReview = false;
            }
            record.updatedAt = new Date().toISOString();
          } else if (record.importSource) {
            if (
              next.vendors.some(
                (vendor) =>
                  vendor.id !== record.id &&
                  normalName(vendor.name) === normalName(record.name),
              )
            )
              throw adminError("Restaurant name already exists.", 409);
            if (body.status && !["DRAFT", "PUBLISHED"].includes(body.status))
              throw adminError("Invalid restaurant publication status.", 400);
            if (body.identityConfirmed === true) {
              if (/^unidentified\b/i.test(record.name))
                throw adminError(
                  "Enter the confirmed restaurant name before confirming its identity.",
                  400,
                );
              record.identityReview = false;
            }
            if (body.status === "PUBLISHED") {
              if (
                !record.profileImageId ||
                !locationConfirmed(record) ||
                record.identityReview
              )
                throw adminError(
                  "Upload the logo, confirm the restaurant identity and enter its address and GPS coordinates before publication.",
                  400,
                );
              if (
                !record.items.some(
                  (product) => product.available !== false && productConfirmed(product),
                )
              )
                throw adminError(
                  "Confirm at least one menu product before publication.",
                  400,
                );
              record.status = "PUBLISHED";
              record.active = body.active !== false;
              record.publishedAt ||= new Date().toISOString();
              record.publishedBy = session.userId;
            } else {
              record.status = "DRAFT";
              record.active = false;
            }
            record.updatedAt = new Date().toISOString();
          }
          if (previous)
            next.vendors[next.vendors.findIndex((vendor) => vendor.id === previous.id)] =
              record;
          else next.vendors.push(record);
          await persist(next);
          state.vendors = next.vendors;
          return record;
        });
      } else if (
        ["vendors/lifecycle", "vendors/categories", "vendors/product-flags"].includes(action)
      ) {
        authorize("vendors");
        result = await enqueueAuthorized("vendors", async () => {
          const state = getState();
          const next = structuredClone(state);
          const vendor = next.vendors.find(
            (row) => row.id === (action === "vendors/lifecycle" ? body.id : body.vendorId),
          );
          if (!vendor) throw adminError("Restaurant not found.", 404);
          let value;
          if (action === "vendors/lifecycle")
            value = applyLifecycle(vendor, body, session.userId, {
              bankAccounts: financialRuntime?.list("banks") || [],
            });
          else if (action === "vendors/categories")
            value = { categories: saveCategories(vendor, body.categories) };
          else value = { updated: applyProductFlags(vendor, body) };
          vendor.updatedAt = new Date().toISOString();
          await persist(next);
          state.vendors = next.vendors;
          return value;
        });
      } else if (action === "vendors/product-archive") {
        authorize("vendors");
        result = await enqueueAuthorized("vendors", async () => {
          const next = structuredClone(getState());
          const product = next.vendors
            .find((vendor) => vendor.id === body.vendorId)
            ?.items.find((product) => product.id === body.id);
          if (!product) throw adminError("Product not found.", 404);
          product.archived = true;
          product.available = false;
          product.updatedAt = new Date().toISOString();
          await persist(next);
          getState().vendors = next.vendors;
          return product;
        });
      } else if (action === "vendors/product") {
        authorize("vendors");
        if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 100)
          throw adminError("Enter a product name.", 400);
        const options = body.variations || [];
        if (
          !Array.isArray(options) ||
          options.length > 30 ||
          options.some(
            (option) =>
              typeof option.label !== "string" ||
              !option.label.trim() ||
              option.label.length > 80 ||
              !validMenuPrice(option.price),
          )
        )
          throw adminError("Enter valid portion labels and whole-naira prices.", 400);
        if (body.price !== null && !validMenuPrice(body.price))
          throw adminError(
            "Enter a valid whole-naira price, or leave an unconfirmed price blank.",
            400,
          );
        result = await enqueueAuthorized("vendors", async () => {
          const state = getState(),
            next = structuredClone(state),
            vendor = next.vendors.find((vendor) => vendor.id === body.vendorId);
          if (!vendor) throw adminError("Vendor not found.", 404);
          const index = vendor.items.findIndex((product) => product.id === body.id),
            previous = index >= 0 ? vendor.items[index] : {};
          if (body.id && index < 0) throw adminError("Product not found.", 404);
          const id = body.id || randomUUID();
          const variations = options.map((option, position) => ({
            id:
              previous.variations?.find((existing) => existing.id === option.id)?.id ||
              stableId(id, "option", String(position), option.label),
            label: option.label.trim(),
            price: option.price,
            available: option.available !== false,
          }));
          if (
            new Set(variations.map((option) => option.id)).size !== variations.length ||
            new Set(variations.map((option) => option.label.toLowerCase())).size !==
              variations.length
          )
            throw adminError("Portion options must be unique.", 400);
          const product = {
            ...previous,
            id,
            restaurantId: vendor.id,
            name: body.name.trim(),
            price: body.price,
            variations,
            description: String(body.description ?? previous.description ?? "").slice(
              0,
              1000,
            ),
            category: String(body.category ?? previous.category ?? "").slice(0, 80),
            available: body.available !== false,
            createdAt: previous.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          if (product.importSource) {
            if (body.confirmSource === true) {
              product.reviewReasons = [];
              product.priceStatus =
                variations.length || validMenuPrice(product.price)
                  ? "CONFIRMED"
                  : "MISSING";
              product.confirmedBy = session.userId;
              product.confirmedAt = new Date().toISOString();
            } else if (!validMenuPrice(product.price) && !variations.length)
              product.priceStatus = "MISSING";
            if (product.available && !productConfirmed(product))
              throw adminError(
                "Confirm the source price and review notes before enabling this product.",
                400,
              );
            product.status = productConfirmed(product) ? "READY" : "PENDING_REVIEW";
          } else if (
            !validMenuPrice(product.price) &&
            !variations.length &&
            product.available
          )
            throw adminError("An available product requires a confirmed price.", 400);
          if (vendor.menuCategories) {
            const categoryId = stableId(
              vendor.id,
              "category",
              normalName(product.category),
            );
            if (!vendor.menuCategories.some((category) => category.id === categoryId))
              vendor.menuCategories.push({ id: categoryId, name: product.category });
            product.categoryId = categoryId;
          }
          if (index < 0) vendor.items.push(product);
          else vendor.items[index] = product;
          await persist(next);
          state.vendors = next.vendors;
          return product;
        });
      } else if (action === "settings/business") {
        authorize("settings");
        if (
          typeof body.businessName !== "string" ||
          body.businessName.trim().length < 2 ||
          body.businessName.length > 80
        )
          throw adminError("Enter a business name of 2–80 characters.", 400);
        if (
          body.supportEmail &&
          (typeof body.supportEmail !== "string" ||
            body.supportEmail.length > 254 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.supportEmail))
        )
          throw adminError("Invalid support email.", 400);
        for (const field of ["supportPhone", "address"])
          if (
            body[field] &&
            (typeof body[field] !== "string" || body[field].length > 200)
          )
            throw adminError("Invalid business contact details.", 400);
        result = await enqueueAuthorized("settings", async () => {
          const next = structuredClone(getState());
          next.businessProfile = {
            businessName: body.businessName.trim(),
            supportEmail: body.supportEmail || "",
            supportPhone: body.supportPhone || "",
            address: body.address || "",
          };
          await persist(next);
          getState().businessProfile = next.businessProfile;
          return next.businessProfile;
        });
      } else if (action === "settings/pricing") {
        authorize("settings");
        if (typeof body.reason !== "string" || body.reason.length < 5)
          throw adminError("Record the pricing change reason.", 400);
        result = await enqueueAuthorized("settings", async () => {
          if (body.id === "taxi") return rideEngine.settings(actor(session), body.values);
          if (body.id === "packages")
            return packageEngine.configure(actor(session), body.values);
          if (body.id !== "food") throw adminError("Invalid pricing service.", 400);
          const next = structuredClone(getState());
          for (const key of ["base", "perKm", "service"]) {
            if (
              !Number.isSafeInteger(body.values[key]) ||
              body.values[key] < 0 ||
              body.values[key] > 100000
            )
              throw adminError("Invalid delivery pricing.", 400);
            next.pricing[key] = body.values[key];
          }
          await persist(next);
          getState().pricing = next.pricing;
          return next.pricing;
        });
        save("pricing-history", {
          id: randomUUID(),
          service: body.id,
          values: result,
          actor: session.userId,
          reason: body.reason,
          createdAt: new Date().toISOString(),
        });
      } else if (action === "notifications/send") {
        authorize("notifications");
        if (
          typeof body.message !== "string" ||
          body.message.trim().length < 5 ||
          body.message.length > 500
        )
          throw adminError("Announcement must contain 5–500 characters.", 400);
        if (
          ![
            "CUSTOMERS",
            "SELECTED_CUSTOMERS",
            "TAXI_DRIVER",
            "DELIVERY_RIDER",
            "COMPANY_FLEET",
            "INDEPENDENT_PARTNER",
          ].includes(body.segment)
        )
          throw adminError("Select a supported recipient segment.", 400);
        if (
          body.segment === "SELECTED_CUSTOMERS" &&
          (!Array.isArray(body.userIds) ||
            !body.userIds.length ||
            body.userIds.length > 200 ||
            body.userIds.some(
              (id) =>
                !accounts.some(
                  (account) => account.id === id && account.role !== "admin",
                ),
            ))
        )
          throw adminError("Choose up to 200 existing customer account IDs.", 400);
        result = await enqueueAuthorized("notifications", async () => {
          const next = structuredClone(getState());
          const members = partnerEngine.documents("partner_memberships");
          const recipients =
            body.segment === "SELECTED_CUSTOMERS"
              ? [...new Set(body.userIds)]
              : body.segment === "CUSTOMERS"
                ? accounts
                    .filter((account) => account.role !== "admin")
                    .map((account) => account.id)
                : members
                    .filter(
                      (member) =>
                        member.services.includes(body.segment) ||
                        member.category === body.segment,
                    )
                    .map((member) => member.userId);
          const announcement = {
            id: randomUUID(),
            message: body.message.trim(),
            segment: body.segment,
            recipients: recipients.length,
            status: "IN_APP_RECORDED",
            pushStatus: "NOT_CONFIGURED",
            actor: session.userId,
            createdAt: new Date().toISOString(),
          };
          for (const userId of recipients) {
            const account = accounts.find((account) => account.id === userId);
            const member = members.find((member) => member.userId === userId);
            next.notifications.push({
              id: randomUUID(),
              customerId: userId,
              driverId: member?.driverId || account?.driverId,
              title: "RushBox announcement",
              message: announcement.message,
              createdAt: announcement.createdAt,
              read: false,
            });
          }
          await persist(next);
          getState().notifications = next.notifications;
          save("announcements", announcement);
          return announcement;
        });
      } else if (action === "staff") {
        authorize("staff");
        if (!accounts.some((account) => account.id === body.userId))
          throw adminError("Select an existing account.", 400);
        const staff = security.staff(body.userId);
        if (!staff) {
          security.rbac.requireSuper(session);
          if (
            process.env.NODE_ENV === "production" &&
            !accounts.find((a) => a.id === body.userId)?.phoneVerified
          )
            throw adminError("Use a verified administrator invitation for this account.");
          security.requireFreshMfa(session);
          const values = security.rbac.validateAssignments([body.role], []);
          security.saveStaff({
            userId: body.userId,
            role: body.role,
            active: body.active !== false,
            rbacVersion: 1,
            createdAt: Date.now(),
          });
          security.rbac.assign(body.userId, values);
          security.audit(session.userId, "ADMIN_EXISTING_ACCOUNT_ASSIGNED", body.userId, {
            roleIds: values.roleIds,
          });
          result = { success: true };
        } else
          result = security.rbac.updateAccount(session, {
            userId: body.userId,
            roleIds: [body.role],
            permissions: [],
            active: body.active !== false,
          });
      } else {
        throw adminError("This action has not been implemented.", 404);
      }
      security.audit(session.userId, action, body.id || body.userId || result?.id || "", {
        action: body.action,
        vendorId: action.startsWith("vendors/")
          ? body.vendorId || body.id || result?.id
          : undefined,
        reason: body.reason,
        decision: body.decision,
        ip: clientInfo(request).ip,
        module: action.split("/")[0],
        result: "SUCCESS",
        requestReference: body.requestId || undefined,
      });
      security.rbac.approvals.finish(executingApprovalId, true);
      notify();
      return send(200, result || { success: true });
    } catch (error) {
      if (executingApprovalId) security.rbac.approvals.finish(executingApprovalId, false);
      const visible = publicError(error, "Admin " + url.pathname);
      if (response.headersSent) return response.end();
      if (requestSession && [401, 403, 428].includes(visible.status))
        security.audit(requestSession.userId, "ADMIN_ACCESS_DENIED", projectAction, {
          ip: clientInfo(request).ip,
          result: "DENIED",
          reason: visible.message,
        });
      return send(visible.status, {
        error: visible.message,
        ...(error.code === "ADMIN_STEP_UP_REQUIRED" ? { code: error.code } : {}),
      });
    }
  };
  handle.attachServer = (server) => {
    const io = new Server(server, {
      path: "/admin-socket.io",
      transports: ["websocket"],
      maxHttpBufferSize: 2048,
      allowRequest: (request, callback) =>
        callback(null, request.headers.origin === adminOrigin.origin),
    });
    adminIo = io;
    io.use((socket, next) => {
      const grant = tickets.get(socket.handshake.auth.ticket);
      tickets.delete(socket.handshake.auth.ticket);
      const session = grant && security.session(grant.token);
      if (
        !grant ||
        grant.expiresAt < Date.now() ||
        !session?.permissions.some((permission) =>
          ["operations", "support"].includes(permission),
        )
      )
        return next(new Error("Admin socket authorization expired."));
      socket.data.token = grant.token;
      next();
    });
    const timer = setInterval(() => {
      for (const socket of io.sockets.sockets.values()) {
        const current = security.session(socket.data.token);
        if (
          !current?.permissions.some((permission) =>
            ["operations", "support"].includes(permission),
          )
        )
          socket.disconnect(true);
        else socket.emit("admin:update", { at: Date.now() });
      }
      support.cleanup();
    }, 2000);
    timer.unref();
    server.on("close", () => clearInterval(timer));
  };
  handle.mobileSecurityEvent = (userId, action) => {
    if (
      [
        "MOBILE_BIOMETRIC_LOGIN",
        "MOBILE_BIOMETRIC_DISABLED",
        "MOBILE_DEVICE_REMOVED",
      ].includes(action)
    )
      security.audit(userId, action, userId);
  };
  return handle;
}
