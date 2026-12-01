export const packageDefaults = {
  base: 800,
  perKm: 180,
  serviceFee: 100,
  includedWeightKg: 2,
  perExtraKg: 80,
  maxWeightKg: 20,
  sizeSurcharges: { small: 0, medium: 300, large: 700 },
  cashEnabled: true,
  independentCommission: 0.15,
  prioritizeCompany: false,
  categories: [
    "documents",
    "clothing",
    "groceries",
    "electronics",
    "personal_items",
    "other",
  ],
  prohibitedKeywords: [
    "weapon",
    "weapons",
    "firearm",
    "ammunition",
    "explosive",
    "explosives",
    "illegal drugs",
    "petrol",
    "gasoline",
    "gas cylinder",
    "live animal",
    "stolen",
    "hazardous chemical",
    "cash",
  ],
  zones: [],
};

export const packageClosed = (delivery) =>
  ["DELIVERED", "CANCELLED"].includes(delivery.status) ||
  (delivery.status === "FAILED_DELIVERY" &&
    !["REQUIRED", "IN_TRANSIT"].includes(delivery.returnStatus));
export const packageAccepted = (delivery) => Boolean(delivery.timestamps?.RIDER_ASSIGNED);
export const packagePickedUp = (delivery) =>
  Boolean(delivery.timestamps?.PACKAGE_PICKED_UP || delivery.timestamps?.IN_TRANSIT);
export const packageTarget = (delivery) =>
  delivery.status === "FAILED_DELIVERY"
    ? delivery.pickup
    : packagePickedUp(delivery)
      ? delivery.destination
      : delivery.pickup;
export const canPackageCommunicate = (delivery, user) =>
  packageAccepted(delivery) &&
  !packageClosed(delivery) &&
  (delivery.customerId === user.id ||
    (user.role === "partner" && delivery.riderId === user.driverId));

export function requiredText(value, label, maximum = 500) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum)
    throw new Error(`${label} is required (maximum ${maximum} characters)`);
  return value.trim();
}

export function validatePackage(settings, payload) {
  const description = requiredText(payload.description, "Package description");
  if (!settings.categories.includes(payload.category))
    throw new Error("Choose an enabled package category");
  if (!["small", "medium", "large"].includes(payload.size))
    throw new Error("Choose a package size");
  if (
    !Number.isFinite(payload.weightKg) ||
    payload.weightKg < 0.1 ||
    payload.weightKg > settings.maxWeightKg
  )
    throw new Error(
      `Estimated weight must be between 0.1 and ${settings.maxWeightKg} kg`,
    );
  const instructions =
    typeof payload.instructions === "string" ? payload.instructions.trim() : "";
  if (instructions.length > 500)
    throw new Error("Handling instructions must be under 500 characters");
  const haystack = `${description} ${instructions}`.toLowerCase();
  for (const word of settings.prohibitedKeywords) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(haystack))
      throw new Error(`This package contains a restricted item: ${word}`);
  }
  if (payload.acceptedRestrictions !== true)
    throw new Error("Confirm that the package contains no prohibited or unsafe goods");
  const recipientName = requiredText(payload.recipientName, "Recipient name", 100);
  const phone = requiredText(payload.recipientPhone, "Recipient phone", 30).replace(
    /[\s()-]/g,
    "",
  );
  if (!/^(?:0[789]\d{9}|\+[1-9]\d{7,14})$/.test(phone))
    throw new Error("Enter a valid recipient phone number");
  const recipientInstructions =
    typeof payload.recipientInstructions === "string"
      ? payload.recipientInstructions.trim()
      : "";
  if (recipientInstructions.length > 500)
    throw new Error("Recipient instructions must be under 500 characters");
  return {
    description,
    category: payload.category,
    size: payload.size,
    weightKg: payload.weightKg,
    instructions,
    recipientName,
    recipientPhone: phone,
    recipientInstructions,
    photoId: payload.photoId || null,
    acceptedRestrictions: true,
  };
}
