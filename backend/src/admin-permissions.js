// This catalog defines supported server capabilities, not runtime role grants.
// Editable role grants and per-administrator assignments live in SQLite.
const groups = {
  Dashboard: {
    "dashboard.view": "View dashboard",
    "analytics.operations.view": "View operational analytics",
    "analytics.financial.view": "View financial analytics",
  },
  Customers: {
    "customers.view": "View customers",
    "customers.edit": "Edit customer information",
    "customers.suspend": "Suspend customers",
    "customers.reactivate": "Reactivate customers",
    "customers.complaints.view": "Review customer complaints",
  },
  Taxi: {
    "taxi.view": "View taxi bookings",
    "taxi.active.view": "View active trips",
    "drivers.manage": "Manage taxi drivers",
    "taxi.assign": "Assign taxi drivers",
    "taxi.locations.view": "Monitor driver locations",
    "taxi.cancel": "Cancel trips",
    "taxi.disputes.resolve": "Resolve trip disputes",
  },
  Delivery: {
    "delivery.food.view": "View food orders",
    "delivery.packages.view": "View package deliveries",
    "delivery.errands.view": "View errands",
    "delivery.assign": "Assign riders",
    "delivery.reassign": "Reassign riders",
    "delivery.locations.view": "Monitor deliveries",
    "delivery.status.manage": "Manage delivery statuses",
    "delivery.cancel": "Cancel delivery requests",
    "delivery.disputes.resolve": "Resolve delivery disputes",
    "riders.manage": "Manage delivery riders",
  },
  Restaurants: {
    "restaurants.view": "View restaurants",
    "restaurants.create": "Create restaurants",
    "restaurants.edit": "Edit restaurant profiles",
    "restaurants.approve": "Approve restaurants",
    "restaurants.suspend": "Suspend restaurants",
    "restaurants.menus.manage": "Manage menus",
    "restaurants.categories.manage": "Manage menu categories",
    "restaurants.prices.update": "Update food prices",
    "restaurants.availability.manage": "Manage food availability",
  },
  Verification: {
    "verification.applications.view": "View partner applications",
    "verification.documents.view": "Review verification documents",
    "verification.taxi.approve": "Approve taxi drivers",
    "verification.delivery.approve": "Approve delivery riders",
    "verification.reject": "Reject partner applications",
    "partners.suspend": "Suspend partners",
    "partners.reactivate": "Reactivate partners",
    "fleet.manage": "Manage company fleet",
  },
  Finance: {
    "finance.revenue.view": "View platform revenue",
    "finance.payments.view": "View payment transactions",
    "finance.wallets.view": "View customer wallets",
    "finance.driver_earnings.view": "View driver earnings",
    "finance.rider_earnings.view": "View rider earnings",
    "finance.settlements.view": "View restaurant settlements",
    "finance.reconciliation.view": "View payment reconciliation",
    "finance.checkouts.view": "View incomplete checkouts",
    "finance.withdrawals.view": "View withdrawals",
    "finance.withdrawals.review": "Review withdrawals",
    "finance.withdrawals.approve": "Approve withdrawals",
    "finance.withdrawals.reject": "Reject withdrawals",
    "finance.payouts.execute": "Execute authorized payouts",
    "finance.settlements.manage": "Manage restaurant settlements",
    "finance.refunds.initiate": "Initiate refunds",
    "finance.refunds.approve": "Approve refunds",
    "finance.refunds.execute": "Execute approved refunds",
    "finance.reports.export": "Export financial reports",
    "finance.wallet_adjustments.initiate": "Initiate wallet adjustments",
    "finance.wallet_adjustments.execute": "Execute approved wallet adjustments",
    "finance.wallet_adjustments.approve": "Approve wallet adjustments",
    "finance.ledger.view": "View financial ledger",
    "finance.cash.reconcile": "Reconcile cash collections",
    "finance.activation.manage": "Activate reconciled finance ledger",
    "finance.banks.manage": "Review settlement bank accounts",
    "finance.compensation.manage": "Manage company compensation",
    "finance.subscriptions.manage": "Review partner subscriptions",
  },
  "Finance settings": {
    "finance.config.taxi": "Update taxi service charges",
    "finance.config.delivery": "Update delivery service charges",
    "finance.config.package": "Update package service charges",
    "finance.config.errand": "Update errand service charges",
    "finance.config.food": "Update food service percentage",
    "finance.config.distance": "Update started 5 km band price",
    "finance.config.taxi_subscription": "Update taxi weekly fees",
    "finance.config.rider_subscription": "Update rider weekly fees",
    "finance.config.withdrawals": "Update withdrawal limits and fees",
  },
  Support: {
    "support.view": "View support requests",
    "support.respond": "Respond to complaints",
    "support.disputes.manage": "Manage support disputes",
    "support.financial.escalate": "Escalate financial complaints",
    "support.resolve": "Resolve support tickets",
  },
  Marketing: {
    "marketing.banners.manage": "Manage promotional banners",
    "marketing.discounts.manage": "Manage discounts",
    "marketing.coupons.manage": "Manage coupons",
    "marketing.campaigns.manage": "Manage campaigns",
    "marketing.push.send": "Send authorized push notifications",
    "marketing.announcements.manage": "Manage announcements",
  },
  Settings: {
    "settings.view": "View permitted settings",
    "settings.operations.manage": "Manage operational settings",
    "settings.services.manage": "Manage service availability",
    "settings.locations.manage": "Manage operating locations",
    "settings.notifications.manage": "Manage notification preferences",
  },
  Administration: {
    "administration.accounts.manage": "Manage administrator accounts",
    "administration.roles.manage": "Manage roles and permissions",
    "administration.audit.view": "View administrator activity logs",
    "administration.sessions.manage": "Manage administrator sessions",
    "administration.approvals.configure": "Configure financial approval policies",
  },
};
export const permissionCatalog = Object.entries(groups).flatMap(([module, entries]) =>
  Object.entries(entries).map(([id, label]) => ({ id, label, module })),
);
const ids = permissionCatalog.map((row) => row.id);
const fromGroups = (...names) =>
  permissionCatalog.filter((row) => names.includes(row.module)).map((row) => row.id);
export const roleTemplates = {
  SUPER_ADMIN: { name: "Super Admin", permissions: ids, protected: true },
  FINANCE_ADMIN: {
    name: "Finance Admin",
    permissions: [...fromGroups("Dashboard", "Finance", "Finance settings")].filter(
      (id) => id !== "analytics.operations.view",
    ),
  },
  DELIVERY_ADMIN: {
    name: "Delivery Admin",
    permissions: [
      ...fromGroups("Delivery"),
      "finance.rider_earnings.view",
      "dashboard.view",
      "verification.applications.view",
      "verification.documents.view",
      "verification.delivery.approve",
      "verification.reject",
      "partners.suspend",
      "partners.reactivate",
    ],
  },
  TRANSPORT_ADMIN: {
    name: "Transport Admin",
    permissions: [
      ...fromGroups("Taxi"),
      "dashboard.view",
      "verification.applications.view",
      "verification.documents.view",
      "verification.taxi.approve",
      "verification.reject",
      "partners.suspend",
      "partners.reactivate",
    ],
  },
  RESTAURANT_ADMIN: { name: "Restaurant Admin", permissions: fromGroups("Restaurants") },
  SUPPORT_ADMIN: {
    name: "Customer Support Admin",
    permissions: [
      ...fromGroups("Support"),
      "dashboard.view",
      "customers.view",
      "customers.complaints.view",
    ],
  },
  VERIFICATION_ADMIN: {
    name: "Verification Admin",
    permissions: fromGroups("Verification"),
  },
  MARKETING_ADMIN: { name: "Marketing Admin", permissions: fromGroups("Marketing") },
  OPERATIONS_ADMIN: {
    name: "Operations Admin",
    permissions: fromGroups(
      "Dashboard",
      "Customers",
      "Taxi",
      "Delivery",
      "Restaurants",
      "Verification",
      "Support",
      "Marketing",
    ).filter((id) => id !== "analytics.financial.view"),
  },
  CUSTOM_ADMIN: { name: "Custom Admin", permissions: [] },
  DISPATCH_ADMIN: {
    name: "Dispatch Admin",
    permissions: fromGroups("Taxi", "Delivery", "Dashboard").filter(
      (id) => id !== "analytics.financial.view",
    ),
  },
  FLEET_MANAGER: {
    name: "Fleet Manager",
    permissions: fromGroups("Taxi", "Delivery", "Verification", "Dashboard").filter(
      (id) => id !== "analytics.financial.view",
    ),
  },
  VENDOR_MANAGER: {
    name: "Vendor Manager",
    permissions: fromGroups("Restaurants", "Dashboard").filter(
      (id) => id !== "analytics.financial.view",
    ),
  },
};
export const resourcePermissions = {
  overview: ["dashboard.view"],
  analytics: ["analytics.operations.view", "analytics.financial.view"],
  map: ["taxi.locations.view", "delivery.locations.view"],
  customers: ["customers.view"],
  rides: ["taxi.view", "taxi.active.view"],
  packages: ["delivery.packages.view"],
  orders: ["delivery.food.view", "delivery.errands.view"],
  partners: ["drivers.manage", "riders.manage", "verification.applications.view"],
  applications: ["verification.applications.view"],
  fleet: ["fleet.manage"],
  vendors: ["restaurants.view", "marketing.banners.manage"],
  wallets: ["finance.wallets.view"],
  payments: ["finance.payments.view"],
  ledger: ["finance.ledger.view"],
  settlements: [
    "finance.withdrawals.view",
    "finance.withdrawals.approve",
    "finance.wallet_adjustments.initiate",
    "finance.wallet_adjustments.approve",
    "finance.refunds.initiate",
    "finance.refunds.approve",
    "finance.settlements.manage",
  ],
  cash: ["finance.reconciliation.view"],
  "vendor-settlements": ["finance.settlements.view"],
  "vendor-directory": ["restaurants.view"],
  "vendor-detail": ["restaurants.view"],
  "finance-v2": ids.filter(
    (id) => id.startsWith("finance.") || id === "analytics.financial.view",
  ),
  support: ["support.view"],
  notifications: ["marketing.announcements.manage"],
  settings: ["settings.view"],
  "pricing-history": ["settings.view"],
  termii: ["settings.view"],
  staff: ["administration.accounts.manage"],
  audit: ["administration.audit.view"],
  "service-performance": ["analytics.operations.view"],
  "partner-performance": ["analytics.operations.view"],
  "revenue-breakdown": ["analytics.financial.view"],
  "fleet-performance": ["analytics.financial.view"],
  "customer-activity": ["customers.view"],
};
export const actionPermissions = {
  "finance-v2/pt-sync": ["finance.reconciliation.view"],
  "finance-v2/pt-policy": ["administration.approvals.configure"],
  "finance-v2/pt-account": ["administration.approvals.configure"],
  "finance-v2/pt-funding": ["finance.cash.reconcile"],
  "finance-v2/pt-settlement-confirm": ["finance.reconciliation.view"],
  "finance-v2/pt-bulk": ["finance.settlements.manage"],
  "finance-v2/pricing": ids.filter((id) => id.startsWith("finance.config.")),
  "finance-v2/funding-refund": ["finance.refunds.initiate"],
  "finance-v2/paystack-transfer": ["finance.payouts.execute"],
  "finance-v2/paystack-transfer-check": ["finance.reconciliation.view"],
  "finance-v2/paystack-transfer-otp": ["finance.payouts.execute"],
  "finance-v2/activation-propose": ["finance.activation.manage"],
  "finance-v2/activation-approve": ["finance.activation.manage"],
  "finance-v2/bank-save": ["finance.banks.manage"],
  "finance-v2/refund-authorize": ["finance.refunds.initiate"],
  "finance-v2/wallet-adjustment": ["finance.wallet_adjustments.initiate"],
  "finance-v2/bank-details": ["finance.banks.manage"],
  "finance-v2/bank-approve": ["finance.banks.manage"],
  "finance-v2/company-compensation": ["finance.compensation.manage"],
  "finance-v2/budget-reconcile": ["finance.cash.reconcile"],
  "finance-v2/shopping-finance": ["finance.cash.reconcile"],
  "finance-v2/unpaid-taxi-writeoff": ["taxi.disputes.resolve"],
  "finance-v2/shopping-receipt": ["finance.cash.reconcile"],
  "finance-v2/service-arrival-exception": [
    "taxi.disputes.resolve",
    "delivery.disputes.resolve",
  ],
  "finance-v2/dispute-resolve": ["finance.refunds.approve"],
  "finance-v2/evidence-upload": ["finance.withdrawals.review", "finance.refunds.approve"],
  "finance-v2/evidence-read": ["finance.withdrawals.review", "finance.refunds.approve"],
  "finance-v2/subscription-review": ["finance.subscriptions.manage"],
  "finance-v2/cash-reconcile": ["finance.cash.reconcile"],
  "finance-v2/restaurant-withdraw": ["finance.settlements.manage"],
  "payments/reconcile": ["finance.reconciliation.view"],
  "payments/refund": ["finance.refunds.initiate"],
  "payments/refund-check": ["finance.reconciliation.view"],
  "cash/reconcile": ["finance.cash.reconcile"],
  "fleet/document": ["fleet.manage"],
  "fleet/maintenance": ["fleet.manage"],
  "vendors/image": ["restaurants.edit"],
  "vendors/promotion": ["marketing.banners.manage"],
  "vendors/save": ["restaurants.edit", "restaurants.create"],
  "vendors/product": [
    "restaurants.menus.manage",
    "restaurants.prices.update",
    "restaurants.availability.manage",
    "restaurants.categories.manage",
  ],
  "vendors/product-archive": ["restaurants.menus.manage"],
  "vendors/lifecycle": [
    "restaurants.edit",
    "restaurants.approve",
    "restaurants.suspend",
  ],
  "vendors/categories": ["restaurants.categories.manage"],
  "vendors/product-flags": [
    "restaurants.availability.manage",
    "restaurants.menus.manage",
  ],
  "support/message": ["support.respond"],
  "support/call-token": ["support.respond"],
  "support/update": ["support.resolve", "support.financial.escalate"],
  "settings/business": [
    "settings.operations.manage",
    "settings.services.manage",
    "settings.locations.manage",
  ],
  "settings/pricing": ["settings.operations.manage"],
  "notifications/send": ["marketing.push.send", "marketing.announcements.manage"],
  staff: ["administration.accounts.manage"],
};
export function requiredFor(action, method, body = {}, resource) {
  if (action === "rbac" || action.startsWith("rbac/")) return [];
  if (method === "GET") {
    if (/^customers\/[^/]+\/history$/.test(action)) return ["customers.view"];
    if (/^partners\/[^/]+\/history$/.test(action))
      return ["drivers.manage", "riders.manage", "verification.applications.view"];
    if (
      action === "session" ||
      action === "logout" ||
      action === "alerts" ||
      action === "socket-ticket"
    )
      return [];
    if (action === "search") return Object.values(resourcePermissions).flat();
    if (action === "reports") return resourcePermissions[resource] || ["unsupported"];
    if (action === "fleet/zones")
      return [
        "settings.locations.manage",
        "taxi.locations.view",
        "delivery.locations.view",
      ];
    if (action.startsWith("documents/")) return ["verification.documents.view"];
    if (action.startsWith("fleet-documents/")) return ["fleet.manage"];
    if (action.startsWith("catalog-images/")) return ["restaurants.view"];
    if (action.startsWith("photos/")) return ["delivery.packages.view"];
    if (action.startsWith("support/thread/")) return ["support.view"];
    if (action === "vendors/import-review") return ["restaurants.menus.manage"];
    return resourcePermissions[action] || ["unsupported"];
  }
  if (action === "logout" || action === "step-up") return [];
  if (
    ["finance-v2/funding-refund", "payments/refund"].includes(action) &&
    body.approvalId
  )
    return ["finance.refunds.execute"];
  if (body.approvalId && action === "finance-v2/refund-authorize")
    return ["finance.refunds.execute"];
  if (body.approvalId && action === "finance-v2/wallet-adjustment")
    return ["finance.wallet_adjustments.execute"];
  if (action === "vendors/lifecycle")
    return [
      {
        submit: "restaurants.edit",
        draft: "restaurants.edit",
        close: "restaurants.edit",
        reopen: "restaurants.edit",
        approve: "restaurants.approve",
        "request-changes": "restaurants.approve",
        reject: "restaurants.approve",
        publish: "restaurants.approve",
        unpublish: "restaurants.approve",
        suspend: "restaurants.suspend",
        reactivate: "restaurants.suspend",
      }[body.action] || "unsupported",
    ];
  if (action === "vendors/product-flags")
    return body.hidden !== undefined && body.available === undefined
      ? ["restaurants.menus.manage"]
      : ["restaurants.availability.manage"];
  if (action === "customers/status")
    return [body.status === "SUSPENDED" ? "customers.suspend" : "customers.reactivate"];
  if (action === "dispatch/recommendations")
    return [body.service === "rides" ? "taxi.assign" : "delivery.assign"];
  if (action === "orders/action")
    return [
      body.action === "cancel"
        ? "delivery.cancel"
        : body.action === "assign"
          ? "delivery.assign"
          : body.action === "reassign"
            ? "delivery.reassign"
            : "delivery.status.manage",
    ];
  if (action === "rides/action")
    return [
      {
        assign: "taxi.assign",
        cancel: "taxi.cancel",
        resolve: "taxi.disputes.resolve",
        "reconcile-cash": "finance.cash.reconcile",
      }[body.action] || "unsupported",
    ];
  if (action === "packages/action")
    return [
      {
        assign: "delivery.assign",
        cancel: "delivery.cancel",
        resolve: "delivery.disputes.resolve",
        "resolve-dispute": "delivery.disputes.resolve",
        "resolve-return": "delivery.disputes.resolve",
        "approve-proof": "delivery.disputes.resolve",
        "reconcile-cash": "finance.cash.reconcile",
      }[body.action] || "unsupported",
    ];
  if (action === "partners/review")
    return body.decision === "APPROVED"
      ? ["verification.taxi.approve", "verification.delivery.approve"]
      : ["verification.reject"];
  if (action === "partners/member")
    return [body.status === "SUSPENDED" ? "partners.suspend" : "partners.reactivate"];
  if (action === "partners/support")
    return ["support.resolve", "support.disputes.manage"];
  if (["partners/settings", "partners/vehicle", "partners/invite"].includes(action))
    return ["fleet.manage"];
  if (action.startsWith("partners/"))
    return ["fleet.manage", "drivers.manage", "riders.manage"];
  if (action === "finance-v2/withdrawal-review")
    return [
      body.status === "APPROVED"
        ? "finance.withdrawals.approve"
        : body.status === "REJECTED"
          ? "finance.withdrawals.reject"
          : body.status === "PROCESSING" ||
              body.status === "PAID" ||
              body.status === "FAILED"
            ? "finance.payouts.execute"
            : "finance.withdrawals.review",
    ];
  if (action === "finance/request" || action === "finance/review") {
    const suffix = action.endsWith("review") ? "approve" : "initiate";
    return [
      body.kind === "REFUND"
        ? "finance.refunds." + suffix
        : body.kind === "WALLET_ADJUSTMENT"
          ? "finance.wallet_adjustments." + suffix
          : suffix === "approve"
            ? "finance.withdrawals.approve"
            : "finance.settlements.manage",
    ];
  }
  return actionPermissions[action] || ["unsupported"];
}

export function legacyAliases(permissions, superAdmin = false) {
  const has = (...values) => values.some((value) => permissions.includes(value));
  const result = [];
  const rules = {
    overview: has(
      "dashboard.view",
      "analytics.operations.view",
      "analytics.financial.view",
    ),
    operations: permissions.some(
      (p) => p.startsWith("taxi.") || p.startsWith("delivery."),
    ),
    dispatch: has(
      "taxi.assign",
      "taxi.cancel",
      "delivery.assign",
      "delivery.reassign",
      "delivery.cancel",
      "delivery.status.manage",
    ),
    customers: permissions.some((p) => p.startsWith("customers.")),
    partners: permissions.some(
      (p) =>
        p.startsWith("verification.") ||
        p.startsWith("partners.") ||
        p === "drivers.manage" ||
        p === "riders.manage",
    ),
    fleet: has("fleet.manage", "drivers.manage", "riders.manage"),
    vendors: permissions.some(
      (p) => p.startsWith("restaurants.") || p === "marketing.banners.manage",
    ),
    finance: permissions.some(
      (p) => p.startsWith("finance.") || p === "analytics.financial.view",
    ),
    support: permissions.some(
      (p) => p.startsWith("support.") || p.endsWith("disputes.resolve"),
    ),
    notifications: permissions.some((p) => p.startsWith("marketing.")),
    settings: permissions.some((p) => p.startsWith("settings.")),
    staff: superAdmin,
    audit: superAdmin,
  };
  for (const [key, allowed] of Object.entries(rules)) if (allowed) result.push(key);
  return result;
}
