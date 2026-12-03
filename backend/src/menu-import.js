import { createHash } from "node:crypto";

export const importCatalogueKey = "rushbox-restaurant-menus";
export const normalName = (name) =>
  name
    .normalize("NFKD")
    .replace(/[’‘]/g, "'")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
export const stableId = (...parts) =>
  "menu-" + createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
export const slugFor = (name) => normalName(name).replaceAll(" ", "-");
export function validMenuPrice(price) {
  return Number.isSafeInteger(price) && price >= 0 && price <= 1000000;
}
export function locationConfirmed(vendor) {
  return (
    typeof vendor.address === "string" &&
    vendor.address.trim().length >= 3 &&
    Number.isFinite(vendor.location?.latitude) &&
    Number.isFinite(vendor.location?.longitude) &&
    Math.abs(vendor.location.latitude) <= 90 &&
    Math.abs(vendor.location.longitude) <= 180
  );
}
export function restaurantPublished(vendor) {
  // Restaurants without a publication status predate the review workflow and
  // stay live while active. Any status other than PUBLISHED hides the restaurant.
  return (
    vendor.active !== false &&
    !vendor.suspension &&
    (!(vendor.importSource || vendor.status) ||
      (vendor.status === "PUBLISHED" &&
        Boolean(vendor.profileImageId) &&
        locationConfirmed(vendor) &&
        !vendor.identityReview))
  );
}
export function productConfirmed(product) {
  if (product.archived) return false;
  if (product.importSource && product.priceStatus !== "CONFIRMED") return false;
  return product.variations?.length
    ? product.variations.some(
        (option) => validMenuPrice(option.price) && option.available !== false,
      )
    : validMenuPrice(product.price);
}
export function importSummary(state) {
  const vendors = state.vendors.filter(
      (v) => v.importSource?.catalogue === importCatalogueKey,
    ),
    products = vendors.flatMap((v) => v.items);
  return {
    restaurantsDetected: state.menuImport?.restaurantsDetected || vendors.length,
    restaurantsImported: vendors.length,
    categoriesImported: vendors.reduce((n, v) => n + v.menuCategories.length, 0),
    productsImported: products.length,
    productsWithImages: products.filter((p) => p.imageId).length,
    productsWithoutImages: products.filter((p) => !p.imageId).length,
    missingPrices: products.filter((p) => p.priceStatus === "MISSING").length,
    priceReview: products.filter((p) => p.priceStatus !== "CONFIRMED").length,
    clarificationRequired: products.filter((p) => p.reviewReasons?.length).length,
    pendingSetup: vendors.filter((v) => v.status !== "PUBLISHED").length,
    failedImports: state.menuImport?.errors || [],
    imageErrors: state.menuImport?.imageErrors || [],
    imageSearchFailures: state.menuImport?.imageSearchFailures || [],
    source: state.menuImport?.sourceFile,
    sourceSha256: state.menuImport?.sourceSha256,
  };
}
export function prepareMenuImport(state, source, now = new Date().toISOString()) {
  if (
    source.schemaVersion !== 1 ||
    !Array.isArray(source.restaurants) ||
    !source.sourceSha256
  )
    throw Error("Invalid menu source manifest");
  const next = structuredClone(state),
    errors = [],
    changes = [];
  const seen = new Set();
  for (const restaurant of source.restaurants) {
    const nameKey = normalName(restaurant.name);
    if (seen.has(nameKey)) throw Error("Duplicate source restaurant " + restaurant.name);
    seen.add(nameKey);
    if (restaurant.products.length !== restaurant.expectedProducts)
      throw Error("Source product count mismatch " + restaurant.name);
    const id = stableId(importCatalogueKey, nameKey);
    const conflict = next.vendors.find(
      (v) => normalName(v.name) === nameKey && v.id !== id,
    );
    if (conflict) {
      errors.push({
        restaurant: restaurant.name,
        reason: "Existing restaurant name conflict; existing record preserved",
        existingId: conflict.id,
      });
      continue;
    }
    let vendor = next.vendors.find((v) => v.id === id);
    if (!vendor) {
      vendor = {
        id,
        slug: slugFor(restaurant.name),
        name: restaurant.name,
        description: "",
        category: restaurant.categories.join(" · ").slice(0, 80),
        address: "",
        location: null,
        contactPhone: "",
        contactEmail: "",
        profileImageId: null,
        coverImageId: null,
        status: "DRAFT",
        active: false,
        eta: null,
        menuCategories: [],
        items: [],
        createdAt: now,
        updatedAt: now,
        identityReview: restaurant.reviewReasons?.length > 0,
        setupNotes: restaurant.reviewReasons || [],
        sourceNotes: restaurant.notes,
        importSource: {
          catalogue: importCatalogueKey,
          sourceName: restaurant.name,
          sha256: source.sourceSha256,
          pages: restaurant.pages,
        },
      };
      next.vendors.push(vendor);
      changes.push({ restaurant: id, action: "CREATED" });
    }
    for (const category of [
      ...restaurant.categories,
      ...(restaurant.emptyCategories || []),
    ]) {
      const categoryId = stableId(id, "category", normalName(category));
      if (!vendor.menuCategories.some((c) => c.id === categoryId))
        vendor.menuCategories.push({
          id: categoryId,
          name: category,
          emptySourceCategory: (restaurant.emptyCategories || []).includes(category),
        });
    }
    const products = new Set();
    for (const item of restaurant.products) {
      const productId = stableId(id, item.category, item.name);
      if (products.has(productId))
        throw Error("Duplicate source product " + restaurant.name + " " + item.name);
      products.add(productId);
      if (vendor.items.some((p) => p.id === productId)) continue;
      const variations = item.variations.map((v, i) => ({
        id: stableId(productId, "option", String(i), v.label),
        label: v.label,
        price: v.price,
        available: true,
      }));
      for (const option of variations)
        if (!validMenuPrice(option.price)) throw Error("Invalid variation price");
      if (item.price !== null && !validMenuPrice(item.price))
        throw Error("Invalid source price");
      const missing = item.price === null && !variations.length && !item.priceRange;
      const review = item.reviewReasons || [];
      const confirmed =
        !missing &&
        !review.length &&
        (validMenuPrice(item.price) || variations.length > 0);
      vendor.items.push({
        id: productId,
        restaurantId: id,
        categoryId: stableId(id, "category", normalName(item.category)),
        category: item.category,
        name: item.name,
        description: item.description || "",
        price: item.price,
        variations,
        portion: item.portion || null,
        priceRange: item.priceRange || null,
        imageId: null,
        thumbnailId: null,
        imageStatus: "PENDING",
        priceStatus: confirmed ? "CONFIRMED" : missing ? "MISSING" : "REVIEW",
        status: confirmed ? "READY" : "PENDING_REVIEW",
        available: confirmed,
        reviewReasons: review,
        createdAt: now,
        updatedAt: now,
        importSource: {
          catalogue: importCatalogueKey,
          sha256: source.sourceSha256,
          page: item.sourcePage,
          priceText: item.sourcePrice,
          text: item.sourceText,
        },
      });
    }
  }
  next.menuImport = {
    ...(next.menuImport || {}),
    sourceFile: source.sourceFile,
    sourceSha256: source.sourceSha256,
    restaurantsDetected: source.restaurants.length,
    errors,
    lastRunAt: now,
  };
  return { state: next, summary: importSummary(next), changes };
}
