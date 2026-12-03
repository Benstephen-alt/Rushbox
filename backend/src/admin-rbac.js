import { decodeAdminUpload } from "./admin-assets.js";
import { AdminApprovalControl } from "./admin-approval-policy.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { adminError } from "./admin-security.js";
import { normalizePhone } from "./auth.js";
import {
  permissionCatalog,
  roleTemplates,
  resourcePermissions,
  actionPermissions,
  requiredFor,
  legacyAliases,
} from "./admin-permissions.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const canonical = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
const unique = (values) => [...new Set(values)];
export class AdminRbac {
  constructor(security) {
    this.security = security;
    this.db = security.db;
    this.now = security.now;
    this.activationQueue = Promise.resolve();
    this.seed();
    this.approvals = new AdminApprovalControl(this);
  }
  atomic(operation) {
    if (this.db.isTransaction) return operation();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  setting(id, fallback = null) {
    const row = this.db
      .prepare("SELECT document FROM admin_rbac_settings WHERE id=?")
      .get(id);
    return row ? JSON.parse(row.document) : fallback;
  }
  setSetting(id, value) {
    this.db
      .prepare(
        "INSERT INTO admin_rbac_settings VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
      )
      .run(id, JSON.stringify(value));
  }
  seed() {
    this.atomic(() => {
      for (const p of permissionCatalog)
        this.db
          .prepare(
            "INSERT INTO admin_permissions VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET module=excluded.module,label=excluded.label",
          )
          .run(p.id, p.module, p.label);
      for (const [id, template] of Object.entries(roleTemplates)) {
        const exists = this.db.prepare("SELECT 1 FROM admin_roles WHERE id=?").get(id);
        if (!exists) {
          this.db
            .prepare("INSERT INTO admin_roles VALUES (?,?,?,?,0,1,?)")
            .run(
              id,
              template.name,
              "RushBox role template",
              template.protected ? 1 : 0,
              this.now(),
            );
          for (const permission of template.permissions)
            this.db
              .prepare("INSERT OR IGNORE INTO admin_role_permissions VALUES (?,?)")
              .run(id, permission);
        }
      }
      // The protected owner role receives newly supported capabilities safely.
      for (const p of permissionCatalog)
        this.db
          .prepare(
            "INSERT OR IGNORE INTO admin_role_permissions VALUES ('SUPER_ADMIN',?)",
          )
          .run(p.id);
      for (const row of this.db.prepare("SELECT document FROM admin_staff").all()) {
        const staff = JSON.parse(row.document);
        if (staff.rbacVersion) continue;
        if (roleTemplates[staff.role])
          this.db
            .prepare("INSERT OR IGNORE INTO admin_user_roles VALUES (?,?)")
            .run(staff.userId, staff.role);
        staff.rbacVersion = 1;
        staff.createdAt ||= this.now();
        this.security.saveStaff(staff);
      }
      if (!this.setting("primary-super")) {
        const primary =
          this.security.accounts.find((a) => a.role === "admin") ||
          this.db
            .prepare(
              "SELECT user_id FROM admin_user_roles WHERE role_id='SUPER_ADMIN' ORDER BY rowid LIMIT 1",
            )
            .get();
        if (primary)
          this.setSetting("primary-super", { userId: primary.id || primary.user_id });
      }
      if (!this.setting("approval-policy"))
        this.setSetting("approval-policy", {
          enabled: false,
          thresholdsKobo: {
            withdrawals: 0,
            settlements: 0,
            refunds: 0,
            walletAdjustments: 0,
            highValuePayouts: 0,
          },
          revision: 1,
        });
    });
  }
  effective(userId) {
    const roles = this.db
      .prepare(
        "SELECT r.* FROM admin_roles r JOIN admin_user_roles u ON u.role_id=r.id WHERE u.user_id=? AND r.archived=0",
      )
      .all(userId);
    const rolePermissions = this.db
      .prepare(
        "SELECT DISTINCT p.permission_id AS id FROM admin_role_permissions p JOIN admin_user_roles u ON u.role_id=p.role_id JOIN admin_roles r ON r.id=p.role_id WHERE u.user_id=? AND r.archived=0",
      )
      .all(userId)
      .map((p) => p.id);
    const individual = this.db
      .prepare("SELECT permission_id AS id FROM admin_user_permissions WHERE user_id=?")
      .all(userId)
      .map((p) => p.id);
    const superAdmin = roles.some((r) => r.id === "SUPER_ADMIN");
    const granted = unique([...rolePermissions, ...individual]).filter(
      (p) => superAdmin || !p.startsWith("administration."),
    );
    return {
      roles,
      individual,
      superAdmin,
      granularPermissions: granted,
      permissions: [...granted, ...legacyAliases(granted, superAdmin)],
    };
  }
  isSuper(session) {
    return (
      !!session &&
      this.effective(session.userId).superAdmin &&
      this.security.staff(session.userId)?.active
    );
  }
  requireSuper(session) {
    if (!session) throw adminError("Sign in to the admin portal.", 401);
    if (!this.isSuper(session))
      throw adminError(
        "Only a Super Admin can manage administrators and access policies.",
      );
  }
  can(session, permissions) {
    return (
      !!session &&
      (!permissions.length || permissions.some((p) => session.permissions.includes(p)))
    );
  }
  authorize(session, action, method, body, resource) {
    if (!session) throw adminError("Sign in to the admin portal.", 401);
    if (
      (action === "rbac" ||
        action === "staff" ||
        action === "audit" ||
        action.startsWith("rbac/")) &&
      !action.startsWith("rbac/financial-approvals")
    )
      this.requireSuper(session);
    const required = requiredFor(action, method, body, resource);
    this.validateOperation(session, action, { ...body, resource });
    if (!this.can(session, required))
      throw adminError("Your permissions do not allow this action.");
    if (
      method === "POST" &&
      (action.startsWith("finance-v2/") ||
        action.startsWith("finance/") ||
        action === "payments/refund" ||
        action === "cash/reconcile")
    )
      this.security.requireFreshMfa(session);
  }
  requireAll(session, permissions) {
    for (const p of permissions)
      if (!session.permissions.includes(p))
        throw adminError(
          "Missing permission: " +
            (permissionCatalog.find((v) => v.id === p)?.label || "Unsupported operation"),
        );
  }
  validateOperation(session, action, body) {
    if (action === "finance-v2/unpaid-taxi-writeoff")
      this.requireAll(session, ["taxi.disputes.resolve", "finance.cash.reconcile"]);
    if (action === "finance-v2/service-arrival-exception")
      this.requireAll(session, [
        body.service === "taxi" ? "taxi.disputes.resolve" : "delivery.disputes.resolve",
      ]);
    if (this.isSuper(session)) return;
    const context = this.context;
    if (!context) return;
    if (
      action === "reports" &&
      [
        "ledger",
        "wallets",
        "payments",
        "settlements",
        "vendor-settlements",
        "revenue-breakdown",
        "fleet-performance",
      ].includes(body.resource)
    )
      this.requireAll(session, ["finance.reports.export"]);
    if (action.startsWith("documents/")) {
      const document = this.db
        .prepare("SELECT application_id FROM partner_documents WHERE id=?")
        .get(action.slice(10));
      const application =
        document &&
        context.partners
          .documents("partner_applications")
          .find((row) => row.id === document.application_id);
      if (application && !this.partnerServiceAllowed(session, [application.service]))
        throw adminError("This document is outside your authorized services.");
    }
    if (action === "partners/member") {
      const member = context.partners
        .documents("partner_memberships")
        .find((row) => row.id === body.id || row.userId === body.userId);
      if (member && !this.partnerServiceAllowed(session, member.services || []))
        throw adminError("This partner is outside your authorized services.");
    }
    if (action === "partners/review") {
      const app = context.partners
        .documents("partner_applications")
        .find((row) => row.id === body.id);
      if (app && !this.partnerServiceAllowed(session, [app.service]))
        throw adminError("This application is outside your authorized services.");
    }
    if (action === "partners/review" && body.decision === "APPROVED") {
      const app = context.partners
        .documents("partner_applications")
        .find((row) => row.id === body.id);
      if (app)
        this.requireAll(session, [
          app.service === "TAXI_DRIVER"
            ? "verification.taxi.approve"
            : "verification.delivery.approve",
        ]);
    }
    if (
      ["orders/action", "packages/action"].includes(action) &&
      body.action === "assign"
    ) {
      const resource = action.startsWith("orders") ? "orders" : "packages";
      const job = (
        resource === "orders" ? context.getState().orders : context.store.read().packages
      ).find((row) => row.id === body.id);
      if (job && (job.driverId || job.riderId))
        this.requireAll(session, ["delivery.reassign"]);
    }
    if (action === "orders/action") {
      const job = context.getState().orders.find((row) => row.id === body.id);
      if (job)
        this.requireAll(session, [
          job.type === "errand" ? "delivery.errands.view" : "delivery.food.view",
        ]);
    }
    if (/^partners\/[^/]+\/history$/.test(action)) {
      const member = context.partners.membership(action.split("/")[1]);
      if (member && !this.scopeRows("partners", [member], session).length)
        throw adminError("This partner is outside your authorized services.");
    }
    if (action === "finance-v2/pt-bulk")
      this.requireAll(session, ["finance.settlements.manage", "finance.payouts.execute"]);
    if (action === "vendors/save") {
      const old = context.getState().vendors.find((row) => row.id === body.id);
      this.requireAll(session, [old ? "restaurants.edit" : "restaurants.create"]);
      if (body.status === "PUBLISHED" && old?.status !== "PUBLISHED")
        this.requireAll(session, ["restaurants.approve"]);
      if (
        old &&
        ((body.active === false && old.active !== false) || body.status === "SUSPENDED")
      )
        this.requireAll(session, ["restaurants.suspend"]);
    }
    if (
      action === "vendors/product-flags" &&
      body.hidden !== undefined &&
      body.available !== undefined
    )
      this.requireAll(session, [
        "restaurants.availability.manage",
        "restaurants.menus.manage",
      ]);
    if (action === "vendors/product") {
      const old = context
        .getState()
        .vendors.find((row) => row.id === body.vendorId)
        ?.items?.find((row) => row.id === body.id);
      if (!old)
        this.requireAll(session, [
          "restaurants.menus.manage",
          "restaurants.prices.update",
        ]);
      else {
        if (
          ["price", "portions", "variations", "priceStatus"].some(
            (key) => key in body && canonical(body[key]) !== canonical(old[key]),
          )
        )
          this.requireAll(session, ["restaurants.prices.update"]);
        if (
          ["available", "availability", "active"].some(
            (key) => key in body && body[key] !== old[key],
          )
        )
          this.requireAll(session, ["restaurants.availability.manage"]);
        if ("category" in body && body.category !== old.category)
          this.requireAll(session, ["restaurants.categories.manage"]);
        if (
          ["name", "description", "imageId", "confirmed"].some(
            (key) => key in body && canonical(body[key]) !== canonical(old[key]),
          )
        )
          this.requireAll(session, ["restaurants.menus.manage"]);
      }
    }
    if (action === "settings/business")
      this.requireAll(session, ["settings.operations.manage"]);
    if (action === "finance-v2/pricing") {
      const old = context.financialPricing.current()?.config || {},
        next = body.config || {};
      const checks = [
        ["taxi", "finance.config.taxi"],
        ["package", "finance.config.package"],
        ["errand", "finance.config.errand"],
        ["food.deliveryServiceCharge", "finance.config.delivery"],
        ["food.serviceRateBps", "finance.config.food"],
        ["food.restaurantCommissionBps", "finance.config.food"],
        ["food.bandPriceKobo", "finance.config.distance"],
        ["food.maxDistanceMetres", "finance.config.distance"],
        ["food.enabled", "finance.config.food"],
        ["subscriptions.taxi", "finance.config.taxi_subscription"],
        ["subscriptions.rider", "finance.config.rider_subscription"],
        ["withdrawal", "finance.config.withdrawals"],
        ["cash", "finance.config.withdrawals"],
      ];
      const read = (v, path) => path.split(".").reduce((value, key) => value?.[key], v);
      for (const [path, permission] of checks)
        if (canonical(read(old, path)) !== canonical(read(next, path)))
          this.requireAll(session, [permission]);
      if (old.enabled !== next.enabled)
        this.requireAll(session, [...new Set(checks.map((row) => row[1]))]);
    }
  }
  partnerServiceAllowed(session, services) {
    if (this.isSuper(session) || session.permissions.includes("fleet.manage"))
      return true;
    const has = (p) => session.permissions.includes(p);
    const taxi = has("drivers.manage") || has("verification.taxi.approve");
    const delivery = has("riders.manage") || has("verification.delivery.approve");
    if (!taxi && !delivery)
      return has("verification.applications.view") || has("verification.documents.view");
    return services.some((service) =>
      service === "TAXI_DRIVER" ? taxi : service === "DELIVERY_RIDER" && delivery,
    );
  }
  serviceAllowed(session, service) {
    const has = (p) => session.permissions.includes(p);
    return (
      this.isSuper(session) ||
      {
        taxi: has("taxi.view"),
        food: has("delivery.food.view"),
        package: has("delivery.packages.view"),
        errand: has("delivery.errands.view"),
      }[String(service).toLowerCase()] === true
    );
  }
  scopeRows(resource, rows, session) {
    if (this.isSuper(session)) return rows;
    const has = (p) => session.permissions.includes(p);
    if (resource === "settlements")
      return rows.filter(
        (row) =>
          has("finance.ledger.view") ||
          (row.kind === "WALLET_ADJUSTMENT"
            ? has("finance.wallet_adjustments.initiate") ||
              has("finance.wallet_adjustments.approve")
            : row.kind === "REFUND"
              ? has("finance.refunds.initiate") || has("finance.refunds.approve")
              : has("finance.withdrawals.view") ||
                has("finance.withdrawals.approve") ||
                has("finance.settlements.manage")),
      );
    if (resource === "rides" && !has("taxi.view") && has("taxi.active.view"))
      return rows.filter((row) => !["TRIP_COMPLETED", "CANCELLED"].includes(row.status));
    if (resource === "applications")
      return rows
        .filter((row) => this.partnerServiceAllowed(session, [row.service]))
        .map((row) => {
          if (has("verification.documents.view")) return row;
          const { documents, fields, ...safe } = row;
          const publicFields = fields
            ? Object.fromEntries(
                Object.entries(fields).filter(
                  ([key]) =>
                    !/licen[sc]e|identity|bank|bvn|nin|document|passport/i.test(key),
                ),
              )
            : {};
          return { ...safe, fields: publicFields, documents: [] };
        });
    if (resource === "partners") {
      return rows
        .filter((row) => this.partnerServiceAllowed(session, row.services || []))
        .map((row) => {
          const {
            earnings,
            availableEarnings,
            payoutAvailable,
            financial,
            compensation,
            payoutPolicy,
            commission,
            ...safe
          } = row;
          return safe;
        });
    }
    if (resource === "vendors" && !has("delivery.food.view"))
      return rows.map(({ orders, ...row }) => row);
    if (resource === "partner-performance" && !has("analytics.financial.view"))
      return rows.map(({ earnings, revenue, grossValue, completedValue, ...row }) => row);
    if (resource === "service-performance")
      return rows
        .filter((row) => this.serviceAllowed(session, row.service))
        .map((row) =>
          has("analytics.financial.view")
            ? row
            : Object.fromEntries(
                Object.entries(row).filter(
                  ([key]) => !/revenue|earnings|gross|value|amount|fee|money/i.test(key),
                ),
              ),
        );
    if (resource === "orders")
      return rows.filter((row) =>
        row.type === "food"
          ? has("delivery.food.view")
          : row.type === "errand"
            ? has("delivery.errands.view")
            : false,
      );
    if (resource === "customers" && !has("finance.wallets.view"))
      return rows.map(
        ({ wallet, balance, walletBalance, transactions, financialHistory, ...row }) =>
          row,
      );
    if (
      resource === "partners" &&
      !has("finance.driver_earnings.view") &&
      !has("finance.rider_earnings.view")
    )
      return rows.map(
        ({ earnings, payoutAvailable, financial, compensation, ...row }) => row,
      );
    return rows;
  }
  project(action, value, session) {
    if (!session || this.isSuper(session)) return value;
    const has = (...keys) => keys.some((key) => session.permissions.includes(key));
    const result = { ...value };
    if (Array.isArray(result.rows))
      result.rows = this.scopeRows(action, result.rows, session);
    if (/^(customers|partners)\/[^/]+\/history$/.test(action)) {
      result.rows = (result.rows || [])
        .filter((row) => this.serviceAllowed(session, row.type))
        .map((row) => {
          if (has("finance.payments.view")) return row;
          const { amount, paymentStatus, paymentMethod, ...safe } = row;
          return safe;
        });
    }
    if (action === "finance-v2") {
      if (!has("administration.approvals.configure"))
        delete result.notificationCandidates;
      if (
        !has(
          "finance.reconciliation.view",
          "finance.payouts.execute",
          "finance.revenue.view",
        )
      )
        delete result.treasury;
      const balances = result.trialBalance || [];
      if (result.unpaidJourneys)
        result.unpaidJourneys = result.unpaidJourneys.filter(
          (row) =>
            has("finance.payments.view") ||
            (row.service === "taxi"
              ? has("taxi.view", "taxi.active.view")
              : has("delivery.packages.view")),
        );
      result.authorizedBalances = balances
        .filter((row) =>
          row.kind.startsWith("DRIVER_")
            ? has("finance.driver_earnings.view")
            : row.kind.startsWith("RIDER_")
              ? has("finance.rider_earnings.view")
              : row.kind.startsWith("RESTAURANT_")
                ? has("finance.settlements.view")
                : false,
        )
        .map(({ kind, owner_id, debitKobo, creditKobo }) => ({
          kind,
          ownerId: owner_id,
          ownerName:
            this.security.accounts.find((account) => account.id === owner_id)?.name ||
            this.context?.getState?.()?.vendors?.find((vendor) => vendor.id === owner_id)
              ?.name ||
            "Account " + owner_id,
          debitKobo,
          creditKobo,
        }));
      if (has("finance.revenue.view", "analytics.financial.view")) {
        result.revenueSummary = (result.journals || []).map((row) => ({
          createdAt: row.created_at,
          amountKobo: (row.lines || [])
            .filter((line) =>
              ["PLATFORM_REVENUE", "SUBSCRIPTION_REVENUE"].includes(line.kind),
            )
            .reduce((total, line) => total + line.credit_kobo - line.debit_kobo, 0),
        }));
      }
      if (
        !has(
          "finance.payments.view",
          "finance.reconciliation.view",
          "finance.activation.manage",
        )
      )
        delete result.paymentConfiguration;
      if (!has("finance.reconciliation.view")) delete result.webhookBacklog;
      const sections = {
        transactions: ["finance.payments.view"],
        checkouts: ["finance.checkouts.view"],
        withdrawals: [
          "finance.withdrawals.view",
          "finance.withdrawals.review",
          "finance.withdrawals.approve",
          "finance.withdrawals.reject",
          "finance.payouts.execute",
        ],
        banks: [
          "finance.banks.manage",
          "finance.settlements.manage",
          "finance.payouts.execute",
        ],
        subscriptions: ["finance.subscriptions.manage"],
        journals: ["finance.ledger.view"],
        trialBalance: ["finance.ledger.view"],
        migration: ["finance.activation.manage"],
        activations: ["finance.activation.manage"],
        activationSnapshot: ["finance.activation.manage"],
        cash: ["finance.cash.reconcile", "finance.reconciliation.view"],
        allocations: ["finance.revenue.view", "finance.ledger.view"],
        budgets: ["finance.cash.reconcile"],
        unpaidJourneys: [
          "taxi.view",
          "taxi.active.view",
          "delivery.packages.view",
          "finance.payments.view",
        ],
        shoppingExpenses: ["finance.cash.reconcile"],
        shoppingRequests: ["finance.cash.reconcile"],
        shoppingDisbursements: ["finance.cash.reconcile"],
        evidence: ["finance.withdrawals.review", "finance.refunds.approve"],
        audit: ["finance.ledger.view"],
        summary: ["finance.revenue.view", "analytics.financial.view"],
      };
      for (const [key, permissions] of Object.entries(sections))
        if (key in result && !has(...permissions))
          result[key] = Array.isArray(result[key]) ? [] : null;
      if (!has("finance.revenue.view", "analytics.financial.view"))
        for (const key of ["report", "revenue", "reports"])
          if (key in result) result[key] = {};
    }
    if (action === "overview") {
      if (!has("analytics.financial.view"))
        result.metrics = Object.fromEntries(
          Object.entries(result.metrics || {}).filter(
            ([key]) =>
              !/(NGN|revenue|payable|wallet|earnings|withdrawal|receivable|cost|remittance)/i.test(
                key,
              ),
          ),
        );
      for (const key of [
        "Active jobs",
        "New requests",
        "Completed jobs",
        "Cancelled jobs",
        "Online partners",
        "Company fleet members",
        "Independent partners",
        "Pending applications",
        "Delivery riders",
      ]) {
        if (!has("analytics.operations.view")) delete result.metrics?.[key];
      }
      if (!has("analytics.operations.view")) result.series = [];
      const moduleChecks = [
        [/customer/i, "customers.view"],
        [/taxi|trip/i, "taxi.view"],
        [/package/i, "delivery.packages.view"],
        [/food/i, "delivery.food.view"],
        [/support/i, "support.view"],
        [/vendor|restaurant/i, "restaurants.view"],
      ];
      result.metrics = Object.fromEntries(
        Object.entries(result.metrics || {}).filter(([key]) =>
          moduleChecks.every(
            ([pattern, permission]) => !pattern.test(key) || has(permission),
          ),
        ),
      );
      result.recent = (result.recent || []).filter((row) =>
        row.type === "taxi"
          ? has("taxi.view")
          : row.type === "food"
            ? has("delivery.food.view")
            : row.type === "errand"
              ? has("delivery.errands.view")
              : has("delivery.packages.view"),
      );
    }
    if (action === "analytics") {
      result.serviceRows = this.scopeRows(
        "service-performance",
        result.serviceRows || [],
        session,
      );
      if (!has("customers.view")) delete result.customerRows;
      if (!has("drivers.manage", "riders.manage")) delete result.partnerRows;
    }
    if (action === "analytics" && !has("analytics.financial.view"))
      for (const key of ["revenueRows", "fleetRows", "financialSummary"])
        delete result[key];
    if (action === "map") {
      const taxi = has("taxi.locations.view"),
        delivery = has("delivery.locations.view");
      if (!taxi) result.rides = [];
      if (!delivery) {
        result.packages = [];
        result.orders = [];
      }
      const permitted = (driver) =>
        String(driver.role).toLowerCase().includes("taxi") ? taxi : delivery;
      result.drivers = (result.drivers || [])
        .filter(permitted)
        .map(({ fleetProfile, activeJob, ...driver }) => ({
          ...driver,
          activeJob: activeJob
            ? { id: activeJob.id, type: activeJob.type, status: activeJob.status }
            : null,
        }));
      result.partners = (result.partners || []).filter(permitted);
    }
    return result;
  }
  access(session) {
    return {
      modules: Object.entries(resourcePermissions)
        .filter(
          ([, required]) =>
            this.can(session, required) &&
            (!required.some((p) => p.startsWith("administration.")) ||
              this.isSuper(session)),
        )
        .map(([key]) => key)
        .concat(
          this.isSuper(session) ? ["rbac-accounts", "rbac-roles", "rbac-security"] : [],
        ),
      requirements: {
        ...actionPermissions,
        ...Object.fromEntries(
          ["SUSPENDED", "ACTIVE"].map((status) => [
            "customers/status:" + status,
            requiredFor("customers/status", "POST", { status }),
          ]),
        ),
        ...Object.fromEntries(
          [
            "submit",
            "draft",
            "close",
            "reopen",
            "approve",
            "request-changes",
            "reject",
            "publish",
            "unpublish",
            "suspend",
            "reactivate",
          ].map((lifecycle) => [
            "vendors/lifecycle:" + lifecycle,
            requiredFor("vendors/lifecycle", "POST", { action: lifecycle }),
          ]),
        ),
        ...Object.fromEntries(
          ["APPROVED", "REJECTED", "CHANGES_REQUESTED"].map((decision) => [
            "partners/review:" + decision,
            requiredFor("partners/review", "POST", { decision }),
          ]),
        ),
        ...Object.fromEntries(
          ["SUSPENDED", "ACTIVE"].map((status) => [
            "partners/member:" + status,
            requiredFor("partners/member", "POST", { status }),
          ]),
        ),
        ...Object.fromEntries([
          ...["rides/action", "packages/action", "orders/action"].flatMap((route) =>
            [
              "assign",
              "cancel",
              "resolve",
              "resolve-dispute",
              "resolve-return",
              "approve-proof",
              "reconcile-cash",
              "vendor-accept",
              "preparing",
              "ready",
            ].map((action) => [
              route + ":" + action,
              requiredFor(route, "POST", { action }),
            ]),
          ),
          ...["APPROVED", "REJECTED", "PROCESSING", "PAID", "FAILED"].map((status) => [
            "finance-v2/withdrawal-review:" + status,
            requiredFor("finance-v2/withdrawal-review", "POST", { status }),
          ]),
          ...[
            "WALLET_ADJUSTMENT",
            "REFUND",
            "PARTNER_PAYOUT",
            "VENDOR_PAYOUT",
            "COMPANY_COMPENSATION",
            "FLEET_COST",
          ].flatMap((kind) =>
            ["finance/request", "finance/review"].map((route) => [
              route + ":" + kind,
              requiredFor(route, "POST", { kind }),
            ]),
          ),
        ]),
      },
      actions: Object.entries(actionPermissions)
        .filter(([, required]) => this.can(session, required))
        .map(([key]) => key),
    };
  }
  validateAssignments(roleIds, permissions = []) {
    if (
      !Array.isArray(roleIds) ||
      !roleIds.length ||
      roleIds.some((id) => typeof id !== "string") ||
      roleIds.length > 20 ||
      !Array.isArray(permissions) ||
      permissions.length > permissionCatalog.length
    )
      throw adminError("Select at least one valid role.", 400);
    for (const id of unique(roleIds))
      if (!this.db.prepare("SELECT 1 FROM admin_roles WHERE id=? AND archived=0").get(id))
        throw adminError("Select an active role.", 400);
    const supported = new Set(
      permissionCatalog
        .filter((p) => !p.id.startsWith("administration."))
        .map((p) => p.id),
    );
    for (const id of permissions)
      if (!supported.has(id)) throw adminError("Unsupported individual permission.", 400);
    return { roleIds: unique(roleIds), permissions: unique(permissions) };
  }
  assign(userId, values) {
    this.db.prepare("DELETE FROM admin_user_roles WHERE user_id=?").run(userId);
    this.db.prepare("DELETE FROM admin_user_permissions WHERE user_id=?").run(userId);
    for (const id of values.roleIds)
      this.db.prepare("INSERT INTO admin_user_roles VALUES (?,?)").run(userId, id);
    for (const id of values.permissions)
      this.db.prepare("INSERT INTO admin_user_permissions VALUES (?,?)").run(userId, id);
  }
  revoke(userId, actor, reason = "Administrator security action") {
    this.db
      .prepare("DELETE FROM admin_sessions WHERE json_extract(document,'$.userId')=?")
      .run(userId);
    for (const [id, challenge] of this.security.challenges)
      if (challenge.userId === userId) this.security.challenges.delete(id);
    this.security.audit(actor, "ADMIN_SESSIONS_REVOKED", userId, { reason });
  }
  roles() {
    return this.db
      .prepare("SELECT * FROM admin_roles ORDER BY protected DESC,name")
      .all()
      .map((r) => ({
        ...r,
        protected: !!r.protected,
        archived: !!r.archived,
        permissions: this.db
          .prepare(
            "SELECT permission_id FROM admin_role_permissions WHERE role_id=? ORDER BY permission_id",
          )
          .all(r.id)
          .map((p) => p.permission_id),
        administrators: this.db
          .prepare("SELECT user_id FROM admin_user_roles WHERE role_id=?")
          .all(r.id)
          .map((p) => p.user_id),
      }));
  }
  accounts() {
    return this.db
      .prepare("SELECT document FROM admin_staff ORDER BY rowid")
      .all()
      .map((row) => {
        const staff = JSON.parse(row.document),
          account = this.security.accounts.find((a) => a.id === staff.userId);
        const effective = this.effective(staff.userId);
        return {
          userId: staff.userId,
          name:
            [staff.firstName, staff.lastName].filter(Boolean).join(" ") ||
            account?.name ||
            "Account unavailable",
          firstName: staff.firstName || account?.name?.split(" ")[0] || "",
          lastName: staff.lastName || account?.name?.split(" ").slice(1).join(" ") || "",
          email: staff.email || account?.email || "",
          phone: account?.phone || "",
          status: staff.active ? "Active" : "Suspended",
          roleIds: effective.roles.map((r) => r.id),
          roleNames: effective.roles.map((r) => r.name),
          permissions: effective.granularPermissions,
          individualPermissions: effective.individual,
          primary: this.setting("primary-super")?.userId === staff.userId,
          lastLoginAt: staff.lastLoginAt || null,
          createdAt: staff.createdAt || null,
          profileImageId: staff.profileImageId || null,
        };
      });
  }
  sessions() {
    return this.db
      .prepare("SELECT token_hash,document FROM admin_sessions")
      .all()
      .map((row) => {
        const s = JSON.parse(row.document);
        return {
          id: s.id || hash(row.token_hash).slice(0, 32),
          userId: s.userId,
          account:
            this.security.accounts.find((a) => a.id === s.userId)?.name || "Unavailable",
          issuedAt: s.issuedAt || null,
          expiresAt: s.expiresAt,
          ip: s.ip || "Not recorded",
          device: s.userAgent || "Not recorded",
          active: s.expiresAt > this.now() && !!this.security.staff(s.userId)?.active,
        };
      });
  }
  invitations() {
    return this.db
      .prepare(
        "SELECT id,expires_at,status,document FROM admin_invitations ORDER BY rowid DESC",
      )
      .all()
      .map((row) => {
        const v = JSON.parse(row.document);
        return {
          id: row.id,
          expiresAt: row.expires_at,
          status:
            row.status === "PENDING" && row.expires_at <= this.now()
              ? "EXPIRED"
              : row.status,
          firstName: v.firstName,
          lastName: v.lastName,
          email: v.email,
          phone: v.phone,
          roleIds: v.roleIds,
          createdAt: v.createdAt,
          recovery: !!v.recovery,
        };
      });
  }
  snapshot(session) {
    this.requireSuper(session);
    return {
      accounts: this.accounts(),
      roles: this.roles(),
      permissions: permissionCatalog,
      invitations: this.invitations(),
      sessions: this.sessions(),
      approvalPolicy: this.setting("approval-policy"),
      primaryUserId: this.setting("primary-super")?.userId,
    };
  }
  updateRole(session, body) {
    this.requireSuper(session);
    this.security.requireFreshMfa(session);
    return this.atomic(() => {
      const previousRole = body.id
        ? this.roles().find((role) => role.id === body.id)
        : null;
      const old =
        body.id && this.db.prepare("SELECT * FROM admin_roles WHERE id=?").get(body.id);
      if (old?.protected) throw adminError("The Super Admin role is protected.");
      if (old && body.revision !== old.revision)
        throw adminError("This role changed. Refresh before saving.", 409);
      if (
        typeof body.name !== "string" ||
        body.name.trim().length < 2 ||
        body.name.length > 80 ||
        typeof body.description !== "string" ||
        body.description.length > 500
      )
        throw adminError("Enter a role name and description.", 400);
      if (
        !Array.isArray(body.permissions) ||
        body.permissions.some(
          (p) =>
            !permissionCatalog.some((v) => v.id === p) || p.startsWith("administration."),
        )
      )
        throw adminError("Select supported non-owner permissions.", 400);
      if (body.name.trim().toLowerCase() === "super admin")
        throw adminError("The Super Admin role name is reserved.", 400);
      const id = old?.id || "custom-" + randomUUID();
      const users = old
        ? this.db.prepare("SELECT user_id FROM admin_user_roles WHERE role_id=?").all(id)
        : [];
      if (body.archived && users.length)
        throw adminError("Reassign administrators before archiving this role.", 409);
      this.db
        .prepare(
          "INSERT INTO admin_roles VALUES (?,?,?,0,?,1,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,archived=excluded.archived,revision=admin_roles.revision+1",
        )
        .run(
          id,
          body.name.trim(),
          body.description.trim(),
          body.archived ? 1 : 0,
          this.now(),
        );
      this.db.prepare("DELETE FROM admin_role_permissions WHERE role_id=?").run(id);
      for (const permission of unique(body.permissions))
        this.db
          .prepare("INSERT INTO admin_role_permissions VALUES (?,?)")
          .run(id, permission);
      for (const user of users)
        this.revoke(user.user_id, session.userId, "Role permissions changed");
      this.security.audit(
        session.userId,
        old ? "ADMIN_ROLE_UPDATED" : "ADMIN_ROLE_CREATED",
        id,
        {
          name: body.name,
          permissions: unique(body.permissions),
          before: previousRole,
          after: this.roles().find((role) => role.id === id),
        },
      );
      return { success: true, id };
    });
  }
  updateAccount(session, body) {
    this.requireSuper(session);
    return this.atomic(() => {
      const staff = this.security.staff(body.userId);
      if (!staff) throw adminError("Administrator not found.", 404);
      const primary = this.setting("primary-super")?.userId === body.userId;
      if (
        primary &&
        (body.active === false || (body.roleIds && !body.roleIds.includes("SUPER_ADMIN")))
      )
        throw adminError("The primary Super Admin cannot be suspended or demoted.");
      if (
        body.userId === session.userId &&
        (body.roleIds || body.permissions || body.active === false)
      )
        throw adminError("You cannot change your own access permissions.");
      const before = this.accounts().find((a) => a.userId === body.userId);
      if (body.roleIds) {
        const values = this.validateAssignments(body.roleIds, body.permissions || []);
        this.assign(body.userId, values);
        staff.role = values.roleIds.includes("SUPER_ADMIN")
          ? "SUPER_ADMIN"
          : values.roleIds[0];
      }
      if (body.active !== undefined) staff.active = body.active === true;
      for (const key of ["firstName", "lastName", "email"])
        if (body[key] !== undefined) {
          if (
            typeof body[key] !== "string" ||
            body[key].length > (key === "email" ? 254 : 80)
          )
            throw adminError("Invalid profile information.", 400);
          staff[key] = body[key].trim();
        }
      if (body.email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email))
        throw adminError("Enter a valid email address.", 400);
      if (body.phone !== undefined)
        throw adminError(
          "Phone changes require a new verified activation invitation.",
          400,
        );
      if (body.photo) staff.profileImageId = this.profileImage(body.photo, staff.userId);
      staff.updatedAt = this.now();
      this.security.saveStaff(staff);
      this.revoke(body.userId, session.userId, "Administrator profile or access changed");
      this.security.audit(session.userId, "ADMIN_ACCOUNT_UPDATED", body.userId, {
        before,
        after: this.accounts().find((a) => a.userId === body.userId),
      });
      return { success: true };
    });
  }
  profileImage(dataUrl, ownerId) {
    if (!dataUrl) return null;
    const image = decodeAdminUpload(dataUrl, false);
    if (image.bytes.length > 1000000)
      throw adminError("Profile photo must be below 1 MB.", 400);
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO admin_assets VALUES (?,?,?,?,?,?)")
      .run(
        id,
        "ADMIN_PROFILE",
        ownerId,
        image.mime,
        image.bytes,
        JSON.stringify({ id, createdAt: this.now() }),
      );
    return id;
  }
  invite(session, body) {
    this.requireSuper(session);
    this.security.requireFreshMfa(session);
    const values = this.validateAssignments(body.roleIds, body.permissions || []);
    const phone = normalizePhone(body.phone);
    if (
      !phone ||
      !/^\+234[789]\d{9}$/.test(phone) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email || "") ||
      body.email.length > 254 ||
      ![body.firstName, body.lastName].every(
        (v) => typeof v === "string" && v.trim().length >= 1 && v.length <= 80,
      )
    )
      throw adminError("Enter a name, valid email and Nigerian phone number.", 400);
    const existing = this.security.accounts.find(
      (a) => normalizePhone(a.phone) === phone,
    );
    if (body.recovery && (!existing || !this.security.staff(existing.id)))
      throw adminError("Select an existing administrator for recovery.", 400);
    if (existing?.id === this.setting("primary-super")?.userId)
      throw adminError(
        "Use the protected owner recovery procedure for the primary Super Admin.",
      );
    if (this.invitations().some((i) => i.phone === phone && i.status === "PENDING"))
      throw adminError(
        "An invitation is already pending for this number. Revoke it before replacing it.",
        409,
      );
    const token = randomBytes(32).toString("hex"),
      id = randomUUID();
    const invitation = {
      id,
      ...values,
      firstName: body.firstName.trim(),
      lastName: body.lastName.trim(),
      email: body.email.trim().toLowerCase(),
      phone,
      createdAt: this.now(),
      createdBy: session.userId,
      recovery: !!body.recovery,
      existingUserId: existing?.id || null,
    };
    this.atomic(() => {
      if (body.photo) invitation.profileImageId = this.profileImage(body.photo, id);
      this.db
        .prepare("INSERT INTO admin_invitations VALUES (?,?,?,'PENDING',?)")
        .run(id, hash(token), this.now() + 86400000, JSON.stringify(invitation));
      if (body.recovery) {
        const staff = this.security.staff(existing.id);
        staff.active = false;
        this.security.saveStaff(staff);
        this.revoke(
          existing.id,
          session.userId,
          "Super Admin initiated verified account recovery",
        );
      }
      this.security.audit(
        session.userId,
        body.recovery ? "ADMIN_RECOVERY_INITIATED" : "ADMIN_INVITATION_CREATED",
        id,
        {
          phone: phone.slice(0, 4) + "••••" + phone.slice(-4),
          roleIds: values.roleIds,
          expiresInHours: 24,
        },
      );
    });
    const origin = process.env.ADMIN_ORIGIN || "http://127.0.0.1:3200";
    return {
      id,
      activationUrl: `${origin}/activate#invitation=${token}`,
      expiresAt: this.now() + 86400000,
      message:
        "Copy this private invitation once and share it securely. It is not stored in readable form. No password is sent.",
    };
  }
  invitation(token) {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
      throw adminError("Invalid or expired invitation.", 400);
    const row = this.db
      .prepare("SELECT * FROM admin_invitations WHERE token_hash=?")
      .get(hash(token));
    if (!row || row.status !== "PENDING" || row.expires_at <= this.now())
      throw adminError("Invalid or expired invitation.", 400);
    return { ...row, value: JSON.parse(row.document) };
  }
  async activationStart(payload, ip, otp) {
    this.security.limit("invitation:" + ip, 10);
    const invite = this.invitation(payload.invitationToken);
    otp.rate("admin-invite:" + hash(invite.id), 3, 900000);
    const challenge = await otp.send(
      { phone: invite.value.phone, purpose: "ADMIN_ACTIVATION" },
      ip,
      "invite:" + invite.id,
      "admin",
    );
    this.security.audit(
      invite.value.existingUserId || "invited-administrator",
      "ADMIN_ACTIVATION_CODE_SENT",
      invite.id,
      { ip, result: "SENT" },
    );
    return {
      ...challenge,
      name: invite.value.firstName,
      existingAccount: !!invite.value.existingUserId,
    };
  }
  activationFinish(payload, ip, otp) {
    const task = this.activationQueue.then(async () => {
      this.security.limit("invitation-finish:" + ip, 15);
      const invite = this.invitation(payload.invitationToken);
      this.validateAssignments(invite.value.roleIds, invite.value.permissions);
      if (
        typeof payload.password !== "string" ||
        payload.password.length < 12 ||
        payload.password.length > 200 ||
        payload.password !== payload.confirmPassword
      )
        throw adminError("Use matching passwords of 12–200 characters.", 400);
      const item = otp.get(payload.challengeId);
      if (
        item.ownerId !== "invite:" + invite.id ||
        item.purpose !== "ADMIN_ACTIVATION" ||
        item.phone !== invite.value.phone
      )
        throw adminError("Verify the invitation phone number.");
      const verified = await otp.verify(
        { challengeId: item.id, code: payload.code },
        ip,
        item.ownerId,
      );
      const account = await this.security.authentication.activateAdministrator({
        ...invite.value,
        password: payload.password,
        confirmPassword: payload.confirmPassword,
        verificationToken: verified.verificationToken,
        invitationId: invite.id,
      });
      return this.atomic(() => {
        this.invitation(payload.invitationToken);
        const staff = this.security.staff(account.id) || {
          userId: account.id,
          createdAt: this.now(),
        };
        Object.assign(staff, {
          active: true,
          firstName: invite.value.firstName,
          lastName: invite.value.lastName,
          email: invite.value.email,
          role: invite.value.roleIds.includes("SUPER_ADMIN")
            ? "SUPER_ADMIN"
            : invite.value.roleIds[0],
          rbacVersion: 1,
        });
        if (invite.value.profileImageId) {
          staff.profileImageId = invite.value.profileImageId;
          this.db
            .prepare("UPDATE admin_assets SET owner_id=? WHERE id=?")
            .run(account.id, staff.profileImageId);
        }
        delete staff.totp;
        delete staff.lastTotpStep;
        this.security.saveStaff(staff);
        this.assign(account.id, invite.value);
        this.db
          .prepare("UPDATE admin_invitations SET status='ACCEPTED' WHERE id=?")
          .run(invite.id);
        this.revoke(
          account.id,
          invite.value.createdBy,
          "Administrator activation requires a fresh MFA sign-in",
        );
        this.security.audit(account.id, "ADMIN_INVITATION_ACCEPTED", invite.id, {
          roleIds: invite.value.roleIds,
          identityVerified: true,
          mfaEnrollmentRequired: true,
        });
        return {
          success: true,
          message:
            "Account activated. Sign in and enroll your authenticator to access the portal.",
        };
      });
    });
    this.activationQueue = task.catch(() => {});
    return task;
  }
}
