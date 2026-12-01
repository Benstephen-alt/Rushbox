import { createHash } from "node:crypto";

function credentials() {
  const key = process.env.GOOGLE_PLACES_SERVER_KEY || process.env.GOOGLE_MAPS_SERVER_KEY;
  if (!key) throw new Error("Google Places address search is not configured");
  return key;
}
function session(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(value))
    throw new Error("Start a new address search session");
  // Existing mobile builds use 48-character booking request IDs for search.
  // Google accepts at most 36 characters. Normalize the legacy ID identically
  // for autocomplete and details so they still belong to one billing session.
  return value.length <= 36
    ? value
    : createHash("sha256").update(value).digest("hex").slice(0, 32);
}
async function googleJson(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    const reason = failure.error?.details?.find((detail) => detail.reason)?.reason;
    // Log only classified provider failures, never keys, signed URLs or queries.
    console.error("Google Places request rejected:", { status: response.status, reason });
    const guidance = reason === "API_KEY_IP_ADDRESS_BLOCKED"
      ? "The backend key's allowed server IP needs updating. Contact support."
      : "Check Places API (New) configuration or try again.";
    throw new Error(
      `Google address search unavailable (${response.status}). ${guidance}`,
    );
  }
  return response.json();
}
export async function mobileAutocomplete(payload) {
  if (
    typeof payload.query !== "string" ||
    payload.query.trim().length < 3 ||
    payload.query.length > 160
  )
    throw new Error("Enter between 3 and 160 characters");
  const body = {
    input: payload.query.trim(),
    sessionToken: session(payload.sessionToken),
    includedRegionCodes: ["ng"],
    languageCode: "en",
  };
  const point = payload.bias;
  if (
    point &&
    Number.isFinite(point.latitude) &&
    Math.abs(point.latitude) <= 90 &&
    Number.isFinite(point.longitude) &&
    Math.abs(point.longitude) <= 180
  ) {
    body.locationBias = {
      circle: {
        center: { latitude: point.latitude, longitude: point.longitude },
        radius: 20000,
      },
    };
  }
  const result = await googleJson(
    "https://places.googleapis.com/v1/places:autocomplete",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": credentials(),
        "X-Goog-FieldMask":
          "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text",
      },
      body: JSON.stringify(body),
    },
  );
  return {
    predictions: (result.suggestions || [])
      .flatMap(({ placePrediction: place }) =>
        place?.placeId && place?.text?.text
          ? [{ placeId: place.placeId, label: place.text.text }]
          : [],
      )
      .slice(0, 5),
  };
}
export async function mobilePlaceDetails(payload) {
  if (
    typeof payload.placeId !== "string" ||
    !/^[A-Za-z0-9_-]{5,200}$/.test(payload.placeId)
  )
    throw new Error("Choose a valid Google address suggestion");
  const url = new URL(
    `https://places.googleapis.com/v1/places/${encodeURIComponent(payload.placeId)}`,
  );
  url.searchParams.set("sessionToken", session(payload.sessionToken));
  const result = await googleJson(url, {
    headers: {
      "X-Goog-Api-Key": credentials(),
      "X-Goog-FieldMask": "id,formattedAddress,location",
    },
  });
  const latitude = result.location?.latitude;
  const longitude = result.location?.longitude;
  if (
    !Number.isFinite(latitude) ||
    Math.abs(latitude) > 90 ||
    !Number.isFinite(longitude) ||
    Math.abs(longitude) > 180
  )
    throw new Error("This address has no usable map location");
  return {
    placeId: result.id,
    label: result.formattedAddress || "Selected address",
    latitude,
    longitude,
  };
}
