export function googleMapsEnabled() {
  return (
    process.env.MAP_PROVIDER === "google" ||
    (!process.env.MAP_PROVIDER && Boolean(process.env.GOOGLE_MAPS_BROWSER_KEY))
  );
}

function serverKey() {
  const key = process.env.GOOGLE_MAPS_SERVER_KEY;
  if (!key)
    throw new Error(
      "Google Maps backend is not configured. Ask support to configure the server API key.",
    );
  return key;
}

export async function googleDrivingRoute(start, end, { allowZeroDistance = false } = {}) {
  const waypoint = (point) => ({
    location: { latLng: { latitude: point.latitude, longitude: point.longitude } },
  });
  const response = await fetch(
    "https://routes.googleapis.com/directions/v2:computeRoutes",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": serverKey(),
        "X-Goog-FieldMask":
          "routes.distanceMeters,routes.duration,routes.polyline.geoJsonLinestring",
      },
      body: JSON.stringify({
        origin: waypoint(start),
        destination: waypoint(end),
        travelMode: "DRIVE",
        routingPreference: "TRAFFIC_AWARE",
        polylineEncoding: "GEO_JSON_LINESTRING",
        languageCode: "en",
        regionCode: "NG",
        units: "METRIC",
      }),
      signal: AbortSignal.timeout(12000),
    },
  );
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    const reason = failure.error?.details?.find((detail) => detail.reason)?.reason;
    const message = String(failure.error?.message || "").replaceAll(
      serverKey(),
      "[redacted]",
    );
    console.error("Google Routes rejected a request:", {
      status: response.status,
      reason,
      message,
    });
    throw new Error(
      `Google driving routes unavailable (${response.status}). Check API configuration or try again.`,
    );
  }
  const route = (await response.json()).routes?.[0];
  const durationSeconds = Number(String(route?.duration || "").replace(/s$/, ""));
  const geometry = route?.polyline?.geoJsonLinestring;
  // Google omits a protobuf distanceMeters value of zero and returns one point
  // when the driver is already at the pickup. This is a valid approach route,
  // but must not authorize a zero-length customer trip/fare quote.
  const distanceMetres = route?.distanceMeters ?? (durationSeconds === 0 ? 0 : NaN);
  if (
    !Number.isFinite(distanceMetres) ||
    distanceMetres < 0 ||
    (distanceMetres === 0 && (!allowZeroDistance || durationSeconds !== 0)) ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds < 0 ||
    (distanceMetres > 0 && durationSeconds === 0) ||
    geometry?.type !== "LineString" ||
    !geometry.coordinates?.length ||
    (geometry.coordinates.length < 2 && distanceMetres !== 0) ||
    !geometry.coordinates.every(
      (point) =>
        Array.isArray(point) &&
        Number.isFinite(point[0]) &&
        Number.isFinite(point[1]) &&
        Math.abs(point[0]) <= 180 &&
        Math.abs(point[1]) <= 90,
    )
  )
    throw new Error("No Google driving route is available between these locations.");
  return {
    distanceMetres,
    durationSeconds,
    geometry:
      geometry.coordinates.length === 1
        ? { ...geometry, coordinates: [geometry.coordinates[0], geometry.coordinates[0]] }
        : geometry,
    atPickup: distanceMetres === 0,
    calculatedAt: Date.now(),
    provider: "google",
  };
}

export async function googleReverseGeocode(point) {
  const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
  url.search = new URLSearchParams({
    latlng: `${point.latitude},${point.longitude}`,
    language: "en",
    key: serverKey(),
  });
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok)
    throw new Error(
      "Address lookup is unavailable. Your exact map coordinates have been retained.",
    );
  const result = await response.json();
  if (!["OK", "ZERO_RESULTS"].includes(result.status))
    throw new Error(
      "Address lookup is unavailable. Your exact map coordinates have been retained.",
    );
  return {
    ...point,
    label:
      result.results?.[0]?.formatted_address ||
      `Map pin (${point.latitude.toFixed(6)}, ${point.longitude.toFixed(6)})`,
    placeId: result.results?.[0]?.place_id || null,
  };
}

