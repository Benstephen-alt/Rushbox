import { distanceMetres } from "./ride-providers.js";

export function zoneAt(zones, point) {
  const zone = zones.find(
    (zone) =>
      zone.enabled !== false &&
      !zone.restricted &&
      distanceMetres(zone, point) <= zone.radiusMetres,
  );
  return zone ? { ...zone, id: zone.id || zone.name } : undefined;
}

export function pointInServiceArea(zones, point) {
  if (
    zones.some(
      (zone) =>
        zone.enabled !== false &&
        zone.restricted &&
        distanceMetres(zone, point) <= zone.radiusMetres,
    )
  )
    return false;
  return !zones.some((zone) => !zone.restricted) || Boolean(zoneAt(zones, point));
}
