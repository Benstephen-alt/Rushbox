import { validCoordinates } from "./rides.js";
import { googleMapsEnabled, googleDrivingRoute } from "./google-maps.js";

let searchQueue = Promise.resolve();
let lastSearch = 0;
const searchCache = new Map();
const routeCache = new Map();

export function coordinates(value) {
  if (!validCoordinates(value))
    throw new Error("Select a valid location on the map or from search");
  return { latitude: value.latitude, longitude: value.longitude };
}

export function distanceMetres(first, second) {
  const radians = (value) => (value * Math.PI) / 180;
  const arc =
    Math.sin(radians(second.latitude - first.latitude) / 2) ** 2 +
    Math.cos(radians(first.latitude)) *
      Math.cos(radians(second.latitude)) *
      Math.sin(radians(second.longitude - first.longitude) / 2) ** 2;
  return 12742000 * Math.asin(Math.min(1, Math.sqrt(arc)));
}

export async function drivingRoute(start, end, { allowZeroDistance = false } = {}) {
  coordinates(start);
  coordinates(end);
  const key =
    `${googleMapsEnabled() ? "google" : "osrm"}:${allowZeroDistance ? "approach" : "trip"}:` +
    [start.longitude, start.latitude, end.longitude, end.latitude]
      .map((value) => value.toFixed(6))
      .join(",");
  const cached = routeCache.get(key);
  if (cached && Date.now() - cached.at < 30000) return cached.route;
  if (googleMapsEnabled()) {
    const route = await googleDrivingRoute(start, end, { allowZeroDistance });
    if (routeCache.size > 500) routeCache.clear();
    routeCache.set(key, { at: Date.now(), route });
    return route;
  }
  const base = process.env.ROUTING_URL || "https://router.project-osrm.org";
  const url = `${base}/route/v1/driving/${start.longitude},${start.latitude};${end.longitude},${end.latitude}?overview=full&geometries=geojson`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok)
    throw new Error("Driving route service unavailable. Try again shortly.");
  const result = await response.json();
  const route = result.routes?.[0];
  if (
    result.code !== "Ok" ||
    !Number.isFinite(route?.distance) ||
    !Number.isFinite(route?.duration) ||
    route.distance < 0 ||
    (route.distance === 0 && !allowZeroDistance) ||
    !route.geometry?.coordinates?.length
  )
    throw new Error("No driving route is available between these locations");
  const output = {
    distanceMetres: route.distance,
    durationSeconds: route.duration,
    geometry: route.geometry,
    calculatedAt: Date.now(),
  };
  if (routeCache.size > 500) routeCache.clear();
  routeCache.set(key, { at: Date.now(), route: output });
  return output;
}

export async function searchPlaces(query) {
  if (typeof query !== "string" || query.trim().length < 3 || query.length > 200)
    throw new Error("Enter at least three characters for address search");
  query = query.trim();
  if (searchCache.has(query)) return searchCache.get(query);
  const operation = searchQueue.then(async () => {
    if (searchCache.has(query)) return searchCache.get(query);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, 1100 - (Date.now() - lastSearch))),
    );
    lastSearch = Date.now();
    const url = new URL(
      "/search",
      process.env.GEOCODING_URL || "https://nominatim.openstreetmap.org",
    );
    url.search = new URLSearchParams({
      q: query,
      format: "jsonv2",
      limit: "5",
      addressdetails: "1",
    });
    const response = await fetch(url, {
      headers: {
        "User-Agent": process.env.MAP_USER_AGENT || "RushBox/0.2 (ride address search)",
        "Accept-Language": "en",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok)
      throw new Error(
        "Address search is unavailable. Select the location on the map instead.",
      );
    const results = (await response.json())
      .map((place) => ({
        label: place.display_name,
        latitude: Number(place.lat),
        longitude: Number(place.lon),
      }))
      .filter(validCoordinates);
    if (searchCache.size > 500) searchCache.clear();
    searchCache.set(query, results);
    return results;
  });
  searchQueue = operation.catch(() => {});
  return operation;
}

// Grid buckets provide a bounded geospatial lookup before expensive driving-route queries.
export class DriverGeoIndex {
  constructor(drivers, now = Date.now()) {
    this.buckets = new Map();
    for (const driver of drivers) {
      if (
        !driver.approved ||
        driver.suspended ||
        !driver.online ||
        !validCoordinates(driver.location) ||
        driver.location.demo ||
        now - driver.location.updatedAt > 120000 ||
        driver.location.updatedAt > now
      )
        continue;
      const key = this.key(driver.location);
      if (!this.buckets.has(key)) this.buckets.set(key, []);
      this.buckets.get(key).push(driver);
    }
  }

  key(point) {
    return `${Math.floor(point.latitude * 10)}:${Math.floor(point.longitude * 10)}`;
  }

  near(point, radius = 12000) {
    const latitudeCells = Math.ceil(radius / 11000) + 1;
    const longitudeCells =
      Math.ceil(
        radius / (11000 * Math.max(0.01, Math.cos((point.latitude * Math.PI) / 180))),
      ) + 1;
    const latitude = Math.floor(point.latitude * 10);
    const longitude = Math.floor(point.longitude * 10);
    const found = [];
    for (let lat = latitude - latitudeCells; lat <= latitude + latitudeCells; lat++) {
      for (
        let lon = longitude - longitudeCells;
        lon <= longitude + longitudeCells;
        lon++
      ) {
        for (const driver of this.buckets.get(`${lat}:${lon}`) || [])
          if (distanceMetres(point, driver.location) <= radius) found.push(driver);
      }
    }
    return found.sort(
      (a, b) => distanceMetres(point, a.location) - distanceMetres(point, b.location),
    );
  }
}
