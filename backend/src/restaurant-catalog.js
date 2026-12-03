import { productConfirmed } from "./menu-import.js";
import { decodeAdminUpload } from "./admin-assets.js";
import { adminError } from "./admin-security.js";
import { vendorOpen } from "./vendor-hours.js";

// Only decoded, bounded raster uploads are accepted; URLs cannot satisfy this rule.
export function validateCatalogImage(dataUrl) {
  const image = decodeAdminUpload(dataUrl);
  const bytes = image.bytes;
  let width = 0;
  let height = 0;
  if (
    image.mime === "image/png" &&
    bytes.length >= 45 &&
    bytes.toString("ascii", 12, 16) === "IHDR" &&
    bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND"
  ) {
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
  } else if (
    image.mime === "image/jpeg" &&
    bytes[bytes.length - 2] === 255 &&
    bytes[bytes.length - 1] === 217
  ) {
    for (let offset = 2; offset + 8 < bytes.length;) {
      if (bytes[offset] !== 255) break;
      const marker = bytes[offset + 1];
      const length = bytes.readUInt16BE(offset + 2);
      if (length < 2 || offset + length + 2 > bytes.length) break;
      if ([192, 193, 194].includes(marker)) {
        height = bytes.readUInt16BE(offset + 5);
        width = bytes.readUInt16BE(offset + 7);
        break;
      }
      offset += length + 2;
    }
  }
  if (!width || !height || width > 6000 || height > 6000 || width * height > 20000000)
    throw adminError(
      "Choose a valid JPEG or PNG image up to 1 MB and 20 megapixels.",
      400,
    );
  return image;
}

export function restaurantProfile(record, body, assets, actor, allowMissing = false) {
  if (body.profileImageId !== undefined || body.profileImage === null)
    throw adminError("Replace the profile picture by uploading a new image.", 400);
  for (const [field, target] of [
    ["profileImage", "profileImageId"],
    ["coverImage", "coverImageId"],
  ]) {
    if (body[field] !== undefined) {
      validateCatalogImage(body[field]);
      record[target] = assets.save("VENDOR_IMAGE", record.id, body[field], {
        actor,
        purpose: field,
      }).id;
    }
  }
  if (!record.profileImageId && !allowMissing)
    throw adminError("Please upload a restaurant profile picture to continue.", 400);
  if (record.profileImageId) {
    const profile = assets.db
      .prepare("SELECT owner_id FROM admin_assets WHERE id=? AND scope=?")
      .get(record.profileImageId, "VENDOR_IMAGE");
    if (!profile || profile.owner_id !== record.id)
      throw adminError("Please upload a restaurant profile picture to continue.", 400);
  }
  for (const [field, maximum] of [
    ["description", 2000],
    ["contactPhone", 40],
    ["contactEmail", 254],
    ["contactName", 100],
  ]) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== "string" || body[field].length > maximum)
        throw adminError(`Invalid restaurant ${field}.`, 400);
      record[field] = body[field].trim();
    }
  }
  return record;
}

function categoryRank(vendor, item) {
  const order = Array.isArray(vendor.menuCategories) ? vendor.menuCategories : [];
  const index = order.findIndex(
    (category) =>
      category.id === item.categoryId ||
      category.name.toLowerCase() === String(item.category || "").toLowerCase(),
  );
  return index < 0 ? order.length : index;
}

export function customerRestaurant(vendor) {
  const reviews = (vendor.reviews || []).filter(
    (review) =>
      review.verified === true &&
      typeof review.comment === "string" &&
      Number.isFinite(review.rating) &&
      review.rating >= 1 &&
      review.rating <= 5,
  );
  // Administrative review records never leave the admin API.
  const {
    lifecycleHistory: _history,
    review: _review,
    suspension: _suspension,
    publishedBy: _publishedBy,
    unpublishedBy: _unpublishedBy,
    temporaryClosure,
    ...publicVendor
  } = vendor;
  return {
    ...publicVendor,
    temporarilyClosed: Boolean(
      temporaryClosure &&
        (!temporaryClosure.until || Date.parse(temporaryClosure.until) > Date.now()),
    ),
    isOpen:
      vendor.active === false
        ? false
        : typeof vendor.hours?.enabled === "boolean" || vendor.temporaryClosure
          ? vendorOpen(vendor)
          : null,
    needsProfileImage: !vendor.profileImageId,
    profileImage: vendor.profileImageId
      ? `/api/vendor-images/${vendor.profileImageId}`
      : null,
    coverImage: vendor.coverImageId ? `/api/vendor-images/${vendor.coverImageId}` : null,
    rating: reviews.length
      ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length
      : null,
    reviewCount: reviews.length,
    reviews: reviews.map(({ rating, comment, createdAt }) => ({
      rating,
      comment,
      createdAt,
    })),
    items: (vendor.items || [])
      .filter(
        (item) =>
          !item.archived && !item.hidden && (!item.importSource || productConfirmed(item)),
      )
      .map((item, position) => ({ item, position }))
      // Follow the administrator's category order; items keep their order inside it.
      .sort((a, b) => categoryRank(vendor, a.item) - categoryRank(vendor, b.item) || a.position - b.position)
      .map(({ item }) => ({
        ...item,
        image:
          item.thumbnailId || item.imageId
            ? `/api/vendor-images/${item.thumbnailId || item.imageId}`
            : null,
      })),
  };
}
