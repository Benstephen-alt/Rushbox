// Restaurant publication lifecycle, readiness checklist and menu helpers used by
// the admin Vendors workspace. Restaurants created before this module existed
// keep their behaviour: a restaurant without a `status` is live while active,
// and imported restaurants keep their DRAFT/PUBLISHED rules.
import {
  locationConfirmed,
  normalName,
  productConfirmed,
  stableId,
  validMenuPrice,
} from "./menu-import.js";
import { adminError } from "./admin-security.js";
import { vendorOpen } from "./vendor-hours.js";

export const publicationStatuses = [
  "DRAFT",
  "PENDING_REVIEW",
  "CHANGES_REQUESTED",
  "APPROVED",
  "REJECTED",
  "PUBLISHED",
  "UNPUBLISHED",
];

export function publicationStatus(vendor) {
  if (vendor.status && publicationStatuses.includes(vendor.status)) return vendor.status;
  return vendor.importSource ? "DRAFT" : "PUBLISHED";
}

// Legacy restaurants were suspended by switching them inactive. Imported drafts
// are also stored inactive, so only legacy (status-less) rows map that way.
export function restaurantSuspended(vendor) {
  if (vendor.suspension) return true;
  return !vendor.status && !vendor.importSource && vendor.active === false;
}

export function temporarilyClosed(vendor, now = Date.now()) {
  const closure = vendor.temporaryClosure;
  if (!closure) return false;
  return !closure.until || Date.parse(closure.until) > now;
}

export function liveMenuItems(vendor) {
  return (vendor.items || []).filter((item) => !item.archived);
}

export function menuCategories(vendor) {
  if (Array.isArray(vendor.menuCategories) && vendor.menuCategories.length)
    return vendor.menuCategories;
  const seen = new Map();
  for (const item of liveMenuItems(vendor)) {
    const name = String(item.category || "").trim();
    if (!name) continue;
    const id = item.categoryId || stableId(vendor.id, "category", normalName(name));
    if (!seen.has(id)) seen.set(id, { id, name });
  }
  return [...seen.values()];
}

const check = (key, label, section, mandatory, status, detail) => ({
  key,
  label,
  section,
  mandatory,
  status,
  detail,
});

// Mandatory checks are the existing publication rules: logo, address with GPS,
// confirmed identity for imported restaurants and one orderable menu item.
export function restaurantReadiness(vendor, { bankAccounts = [] } = {}) {
  const items = liveMenuItems(vendor);
  const orderable = items.filter(
    (item) => item.available !== false && !item.hidden && productConfirmed(item),
  );
  const unpriced = items.filter((item) => !productConfirmed(item));
  // productConfirmed ignores visibility, so hidden items are judged on price alone.
  const withoutImage = items.filter(
    (item) => !item.hidden && !(item.imageId || item.thumbnailId),
  );
  const categories = menuCategories(vendor);
  const banks = bankAccounts.filter((row) => row.ownerId === vendor.id);
  const verifiedBank = banks.some((row) => row.status === "VERIFIED");
  const reviewBank = banks.some((row) => row.status === "IDENTITY_REVIEW");
  const checks = [
    check(
      "profile",
      "Business profile",
      "profile",
      true,
      vendor.name?.trim().length >= 2 && vendor.category?.trim() ? "COMPLETE" : "INCOMPLETE",
      "Restaurant name and cuisine category",
    ),
    check(
      "contact",
      "Contact information",
      "profile",
      false,
      vendor.contactPhone || vendor.contactEmail ? "COMPLETE" : "INCOMPLETE",
      "Phone number or email address",
    ),
    check(
      "logo",
      "Restaurant logo",
      "profile",
      true,
      vendor.profileImageId ? "COMPLETE" : "INCOMPLETE",
      "Shown on the restaurant card and menu",
    ),
    check(
      "cover",
      "Cover image",
      "profile",
      false,
      vendor.coverImageId ? "COMPLETE" : "INCOMPLETE",
      "Large banner on the restaurant page",
    ),
    check(
      "location",
      "Location verification",
      "profile",
      true,
      locationConfirmed(vendor) ? "COMPLETE" : "INCOMPLETE",
      "Street address and map pin",
    ),
    check(
      "identity",
      "Restaurant identity",
      "profile",
      Boolean(vendor.importSource),
      !vendor.importSource
        ? "NOT_APPLICABLE"
        : vendor.identityReview
          ? "REVIEW"
          : "COMPLETE",
      "Imported restaurants need their identity confirmed",
    ),
    check(
      "hours",
      "Operating hours",
      "hours",
      false,
      typeof vendor.hours?.enabled === "boolean" ? "COMPLETE" : "INCOMPLETE",
      "Weekly opening times",
    ),
    check(
      "categories",
      "Menu categories",
      "menu",
      false,
      categories.length ? "COMPLETE" : "INCOMPLETE",
      `${categories.length} ${categories.length === 1 ? "category" : "categories"}`,
    ),
    check(
      "items",
      "Menu items",
      "menu",
      true,
      orderable.length ? "COMPLETE" : "INCOMPLETE",
      `${orderable.length} of ${items.length} items can be ordered`,
    ),
    check(
      "prices",
      "Food prices",
      "menu",
      false,
      !items.length ? "INCOMPLETE" : unpriced.length ? "REVIEW" : "COMPLETE",
      unpriced.length
        ? `${unpriced.length} ${unpriced.length === 1 ? "item needs" : "items need"} a confirmed price`
        : "All items are priced",
    ),
    check(
      "images",
      "Food images",
      "menu",
      false,
      !items.length ? "INCOMPLETE" : withoutImage.length ? "REVIEW" : "COMPLETE",
      withoutImage.length
        ? `${withoutImage.length} ${withoutImage.length === 1 ? "item has" : "items have"} no photo`
        : "Every visible item has a photo",
    ),
    check(
      "verification",
      "Partner account",
      "settlement",
      false,
      vendor.ownerUserId ? "COMPLETE" : "INCOMPLETE",
      "Verified restaurant partner who manages orders",
    ),
    check(
      "settlement",
      "Settlement account",
      "finance",
      false,
      verifiedBank ? "COMPLETE" : reviewBank ? "REVIEW" : "INCOMPLETE",
      verifiedBank
        ? "Verified payout bank account"
        : reviewBank
          ? "Bank account awaiting verification"
          : "No payout bank account yet",
    ),
  ];
  const counted = checks.filter((item) => item.status !== "NOT_APPLICABLE");
  const complete = counted.filter((item) => item.status === "COMPLETE").length;
  const blocking = checks.filter((item) => item.mandatory && item.status !== "COMPLETE");
  return {
    checks,
    complete,
    total: counted.length,
    percent: counted.length ? Math.round((complete / counted.length) * 100) : 0,
    ready: !blocking.length,
    blocking: blocking.map((item) => item.label),
  };
}

const historyLimit = 100;
function remember(vendor, entry) {
  vendor.lifecycleHistory = [entry, ...(vendor.lifecycleHistory || [])].slice(
    0,
    historyLimit,
  );
}

const transitions = {
  submit: ["DRAFT", "CHANGES_REQUESTED", "REJECTED", "UNPUBLISHED"],
  approve: ["PENDING_REVIEW"],
  "request-changes": ["PENDING_REVIEW"],
  reject: ["PENDING_REVIEW"],
  publish: ["DRAFT", "PENDING_REVIEW", "CHANGES_REQUESTED", "APPROVED", "UNPUBLISHED"],
  unpublish: ["PUBLISHED"],
  draft: ["CHANGES_REQUESTED", "REJECTED", "APPROVED", "UNPUBLISHED", "DRAFT"],
};
export const lifecycleActions = [
  ...Object.keys(transitions),
  "suspend",
  "reactivate",
  "close",
  "reopen",
];

// Applies an administrator lifecycle action to a cloned vendor record.
export function applyLifecycle(vendor, body, actor, { bankAccounts = [], now = new Date() } = {}) {
  const action = body.action;
  if (!lifecycleActions.includes(action))
    throw adminError("Choose a valid restaurant action.", 400);
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length > 500) throw adminError("Keep the reason under 500 characters.", 400);
  const needsReason = ["request-changes", "reject", "unpublish", "suspend", "close"];
  if (needsReason.includes(action) && reason.length < 5)
    throw adminError("Record a reason of at least 5 characters.", 400);
  const at = now.toISOString();
  const previous = publicationStatus(vendor);
  const suspended = restaurantSuspended(vendor);
  if (transitions[action]) {
    if (suspended && ["publish", "submit", "approve"].includes(action))
      throw adminError("Reactivate this restaurant before changing its publication.", 409);
    if (!transitions[action].includes(previous))
      throw adminError(
        `This restaurant cannot be moved to that state from ${previous.toLowerCase().replaceAll("_", " ")}.`,
        409,
      );
    const next = {
      submit: "PENDING_REVIEW",
      approve: "APPROVED",
      "request-changes": "CHANGES_REQUESTED",
      reject: "REJECTED",
      publish: "PUBLISHED",
      unpublish: "UNPUBLISHED",
      draft: "DRAFT",
    }[action];
    if (action === "publish") {
      const readiness = restaurantReadiness(vendor, { bankAccounts });
      if (!readiness.ready)
        throw adminError(
          `Complete these before publishing: ${readiness.blocking.join(", ")}.`,
          400,
        );
      vendor.publishedAt = at;
      vendor.publishedBy = actor;
    }
    if (action === "unpublish") {
      vendor.unpublishedAt = at;
      vendor.unpublishedBy = actor;
    }
    if (["approve", "request-changes", "reject"].includes(action))
      vendor.review = { decision: next, reason, by: actor, at };
    if (action === "submit") vendor.review = { decision: next, by: actor, at, reason };
    vendor.status = next;
    // Imported drafts are stored inactive; publication is now the visibility gate.
    if (!suspended) vendor.active = true;
  } else if (action === "suspend") {
    if (suspended) throw adminError("This restaurant is already suspended.", 409);
    vendor.suspension = { reason, by: actor, at };
    vendor.active = false;
  } else if (action === "reactivate") {
    if (!suspended) throw adminError("This restaurant is not suspended.", 409);
    delete vendor.suspension;
    vendor.active = true;
  } else if (action === "close") {
    let until = null;
    if (body.until) {
      const time = Date.parse(body.until);
      if (!Number.isFinite(time) || time <= now.getTime())
        throw adminError("Choose a reopening time in the future.", 400);
      if (time - now.getTime() > 90 * 86400000)
        throw adminError("Temporary closures can last up to 90 days.", 400);
      until = new Date(time).toISOString();
    }
    vendor.temporaryClosure = { reason, until, by: actor, at };
  } else if (action === "reopen") {
    if (!vendor.temporaryClosure)
      throw adminError("This restaurant is not temporarily closed.", 409);
    delete vendor.temporaryClosure;
  }
  vendor.updatedAt = at;
  remember(vendor, {
    action,
    from: previous,
    to: publicationStatus(vendor),
    reason: reason || undefined,
    until: action === "close" ? vendor.temporaryClosure?.until || null : undefined,
    by: actor,
    at,
  });
  return vendor;
}

// Replaces the ordered category list. Renames carry over to the menu items;
// a category that still holds items cannot be removed.
export function saveCategories(vendor, categories) {
  if (!Array.isArray(categories) || categories.length > 60)
    throw adminError("Send up to 60 menu categories.", 400);
  const current = menuCategories(vendor);
  const cleaned = categories.map((category) => {
    const name = typeof category?.name === "string" ? category.name.trim() : "";
    if (name.length < 1 || name.length > 80)
      throw adminError("Category names must be 1–80 characters.", 400);
    const existing = category.id && current.find((row) => row.id === category.id);
    if (category.id && !existing) throw adminError("Menu category not found.", 404);
    return {
      id: existing ? existing.id : stableId(vendor.id, "category", normalName(name)),
      name,
    };
  });
  if (new Set(cleaned.map((row) => normalName(row.name))).size !== cleaned.length)
    throw adminError("Category names must be unique.", 400);
  if (new Set(cleaned.map((row) => row.id)).size !== cleaned.length)
    throw adminError("Category names must be unique.", 400);
  const items = liveMenuItems(vendor);
  const categoryOf = (item) =>
    current.find(
      (row) =>
        row.id === item.categoryId ||
        normalName(row.name) === normalName(String(item.category || "")),
    );
  for (const removed of current.filter((row) => !cleaned.some((c) => c.id === row.id)))
    if (items.some((item) => categoryOf(item)?.id === removed.id))
      throw adminError(
        `Move or remove the items in “${removed.name}” before deleting it.`,
        409,
      );
  for (const item of vendor.items || []) {
    const old = categoryOf(item);
    const replacement = old && cleaned.find((row) => row.id === old.id);
    if (replacement) {
      item.category = replacement.name;
      item.categoryId = replacement.id;
    }
  }
  vendor.menuCategories = cleaned;
  return cleaned;
}

// Bulk availability and visibility changes. Sold-out items stay listed; hidden
// items are removed from the customer menu without being archived.
export function applyProductFlags(vendor, body) {
  if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 300)
    throw adminError("Select between 1 and 300 menu items.", 400);
  if (body.available === undefined && body.hidden === undefined)
    throw adminError("Choose availability or visibility.", 400);
  if (
    (body.available !== undefined && typeof body.available !== "boolean") ||
    (body.hidden !== undefined && typeof body.hidden !== "boolean")
  )
    throw adminError("Invalid menu item change.", 400);
  const now = new Date().toISOString();
  const changed = [];
  for (const id of body.ids) {
    const item = (vendor.items || []).find((row) => row.id === id && !row.archived);
    if (!item) throw adminError("Menu item not found.", 404);
    if (body.available === true && !productConfirmed(item))
      throw adminError(`“${item.name}” needs a confirmed price before it can be sold.`, 400);
    if (body.available !== undefined) item.available = body.available;
    if (body.hidden !== undefined) item.hidden = body.hidden;
    item.updatedAt = now;
    changed.push(item.id);
  }
  return changed;
}

const activeOrder = (order) => !["completed", "cancelled"].includes(order.status);

// One summary row per restaurant for the directory and overview pages.
export function restaurantSummary(vendor, { orders = [], bankAccounts = [], now = Date.now() } = {}) {
  const items = liveMenuItems(vendor);
  const vendorOrders = orders.filter((order) => order.vendorId === vendor.id);
  const completed = vendorOrders.filter((order) => order.status === "completed");
  const readiness = restaurantReadiness(vendor, { bankAccounts });
  const suspended = restaurantSuspended(vendor);
  const closed = temporarilyClosed(vendor, now);
  const scheduledOpen = vendor.hours?.enabled ? vendorOpen(vendor, new Date(now)) : true;
  return {
    id: vendor.id,
    name: vendor.name,
    category: vendor.category || "",
    description: vendor.description || "",
    address: vendor.address || "",
    location: vendor.location || null,
    contactPhone: vendor.contactPhone || "",
    contactEmail: vendor.contactEmail || "",
    profileImageId: vendor.profileImageId || null,
    coverImageId: vendor.coverImageId || null,
    publication: publicationStatus(vendor),
    suspended,
    suspension: vendor.suspension || null,
    temporaryClosure: closed ? vendor.temporaryClosure : null,
    operational: suspended
      ? "SUSPENDED"
      : closed
        ? "TEMPORARILY_CLOSED"
        : scheduledOpen
          ? "OPEN"
          : "CLOSED",
    imported: Boolean(vendor.importSource),
    review: vendor.review || null,
    menuItems: items.length,
    orderableItems: items.filter(
      (item) => item.available !== false && !item.hidden && productConfirmed(item),
    ).length,
    categories: menuCategories(vendor).length,
    orders: vendorOrders.length,
    activeOrders: vendorOrders.filter(activeOrder).length,
    sales: completed.reduce((sum, order) => sum + (Number(order.subtotal) || 0), 0),
    readiness: {
      percent: readiness.percent,
      complete: readiness.complete,
      total: readiness.total,
      ready: readiness.ready,
      blocking: readiness.blocking,
      outstanding: readiness.checks
        .filter((item) => ["INCOMPLETE", "REVIEW"].includes(item.status))
        .map((item) => item.label),
    },
    createdAt: vendor.createdAt || null,
    updatedAt: vendor.updatedAt || null,
    publishedAt: vendor.publishedAt || null,
  };
}

export { validMenuPrice };
