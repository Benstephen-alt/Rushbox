import { randomBytes, createHash } from "node:crypto";
import { accepted, finished } from "./ride-engine.js";
const hash = (token) => createHash("sha256").update(token).digest("hex");
export function createRideSharing(engine, now = Date.now) {
  const db = engine.store.database;
  function owned(user, rideId) {
    const ride = engine.store.read().rides.find((item) => item.id === rideId);
    if (!ride || user.role !== "customer" || ride.customerId !== user.id)
      throw new Error("Customer ride access required");
    return ride;
  }
  return {
    create(user, rideId) {
      const ride = owned(user, rideId);
      if (!accepted(ride) || finished(ride))
        throw new Error(
          "Trip sharing is available only after driver acceptance during an active ride",
        );
      const token = randomBytes(32).toString("base64url");
      const expiresAt = now() + 15 * 60 * 1000;
      db.prepare("DELETE FROM ride_share_links WHERE expires_at<=? OR ride_id=?").run(
        now(),
        ride.id,
      );
      db.prepare("INSERT INTO ride_share_links VALUES (?,?,?,?)").run(
        hash(token),
        ride.id,
        user.id,
        expiresAt,
      );
      return { path: `/api/rides/shared/${token}`, expiresAt };
    },
    revoke(user, rideId) {
      owned(user, rideId);
      db.prepare("DELETE FROM ride_share_links WHERE ride_id=? AND customer_id=?").run(
        rideId,
        user.id,
      );
      return { revoked: true };
    },
    read(token) {
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const link = db
        .prepare("SELECT * FROM ride_share_links WHERE token_hash=?")
        .get(hash(token));
      if (!link || link.expires_at <= now()) return null;
      const ride = engine.store.read().rides.find((item) => item.id === link.ride_id);
      if (!ride || !accepted(ride) || finished(ride)) return null;
      const location = engine
        .deliveryState()
        .drivers.find((driver) => driver.id === ride.driverId)?.location;
      const age = now() - location?.updatedAt;
      const fresh =
        location &&
        !location.demo &&
        Number.isFinite(location.latitude) &&
        Number.isFinite(location.longitude) &&
        age >= -10000 &&
        age <= 30000;
      return {
        status: ride.status,
        destination: ride.destination.label,
        expiresAt: link.expires_at,
        location: fresh
          ? {
              latitude: location.latitude,
              longitude: location.longitude,
              updatedAt: location.updatedAt,
            }
          : null,
      };
    },
  };
}
export function sharedRidePage(nonce) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RushBox shared trip</title><style>body{margin:0;background:#f9fafb;color:#111827;font:16px/1.6 system-ui}main{max-width:460px;margin:10vh auto;padding:28px}h1{color:#f36a16}section{background:white;padding:24px;border-radius:24px}a{color:#c34a08}</style></head><body><main><h1>RushBox</h1><section><h2>Shared trip</h2><p id="status">Checking the secure trip link…</p><p id="destination"></p><p id="gps"></p><a id="map" hidden rel="noreferrer noopener" target="_blank">View current vehicle position in Google Maps</a><p id="expiry"></p></section></main><script nonce="${nonce}">let timer;async function refresh(){try{const r=await fetch(location.pathname+'?format=json',{cache:'no-store'});if(!r.ok){document.getElementById('status').textContent='This trip link has ended, expired or been revoked.';document.getElementById('map').hidden=true;clearInterval(timer);return;}const trip=await r.json();document.getElementById('status').textContent=trip.status.replaceAll('_',' ');document.getElementById('destination').textContent='Destination: '+trip.destination;document.getElementById('expiry').textContent='Link expires '+new Date(trip.expiresAt).toLocaleTimeString();const map=document.getElementById('map');map.hidden=!trip.location;document.getElementById('gps').textContent=trip.location?'Vehicle GPS updated '+new Date(trip.location.updatedAt).toLocaleTimeString():'Waiting for a fresh vehicle location.';if(trip.location)map.href='https://www.google.com/maps/search/?api=1&query='+encodeURIComponent(trip.location.latitude+','+trip.location.longitude);}catch{document.getElementById('status').textContent='Connection interrupted. Retrying…';document.getElementById('map').hidden=true;}}refresh();timer=setInterval(refresh,5000);</script></body></html>`;
}
