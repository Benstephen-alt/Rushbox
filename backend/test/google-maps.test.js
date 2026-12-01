import test from "node:test";
import assert from "node:assert/strict";
import { googleDrivingRoute, googleReverseGeocode } from "../src/google-maps.js";
import { RideStore } from "../src/ride-store.js";
import { RideEngine } from "../src/ride-engine.js";
import { PackageEngine } from "../src/package-engine.js";
import { initialState } from "../src/domain.js";

test("Google Routes requests driving geometry and retains authoritative metres and seconds", async (t) => {
  const original = globalThis.fetch;
  const oldKey = process.env.GOOGLE_MAPS_SERVER_KEY;
  process.env.GOOGLE_MAPS_SERVER_KEY = "fixture-server-key";
  t.after(() => {
    globalThis.fetch = original;
    if (oldKey === undefined) delete process.env.GOOGLE_MAPS_SERVER_KEY;
    else process.env.GOOGLE_MAPS_SERVER_KEY = oldKey;
  });
  const origin = { latitude: 6.8567, longitude: 7.3958 };
  const destination = { latitude: 6.4584, longitude: 7.5464 };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://routes.googleapis.com/directions/v2:computeRoutes");
    assert.equal(options.headers["X-Goog-Api-Key"], "fixture-server-key");
    const body = JSON.parse(options.body);
    assert.equal(body.travelMode, "DRIVE");
    assert.equal(body.routingPreference, "TRAFFIC_AWARE");
    assert.equal(body.polylineEncoding, "GEO_JSON_LINESTRING");
    assert.deepEqual(body.origin.location.latLng, origin);
    return Response.json({
      routes: [
        {
          distanceMeters: 58123,
          duration: "4201s",
          polyline: {
            geoJsonLinestring: {
              type: "LineString",
              coordinates: [
                [7.3958, 6.8567],
                [7.5464, 6.4584],
              ],
            },
          },
        },
      ],
    });
  };
  const result = await googleDrivingRoute(origin, destination);
  assert.equal(result.distanceMetres, 58123);
  assert.equal(result.durationSeconds, 4201);
  assert.equal(result.provider, "google");
  globalThis.fetch = async () => Response.json({ routes: [] });
  await assert.rejects(
    googleDrivingRoute(origin, destination),
    /No Google driving route/,
  );
  globalThis.fetch = async () => new Response("quota", { status: 429 });
  await assert.rejects(googleDrivingRoute(origin, destination), /429/);
});

test("reverse geocoding never moves a manually selected pin to an address centroid", async (t) => {
  const original = globalThis.fetch;
  const oldKey = process.env.GOOGLE_MAPS_SERVER_KEY;
  process.env.GOOGLE_MAPS_SERVER_KEY = "fixture-server-key";
  t.after(() => {
    globalThis.fetch = original;
    if (oldKey === undefined) delete process.env.GOOGLE_MAPS_SERVER_KEY;
    else process.env.GOOGLE_MAPS_SERVER_KEY = oldKey;
  });
  const point = { latitude: 4.8156123, longitude: 7.0498123 };
  globalThis.fetch = async () =>
    Response.json({
      status: "OK",
      results: [
        {
          formatted_address: "Fixture Port Harcourt landmark",
          place_id: "fixture",
          geometry: { location: { lat: 4.82, lng: 7.05 } },
        },
      ],
    });
  const result = await googleReverseGeocode(point);
  assert.equal(result.latitude, point.latitude);
  assert.equal(result.longitude, point.longitude);
  assert.equal(result.label, "Fixture Port Harcourt landmark");
  globalThis.fetch = async () => Response.json({ status: "ZERO_RESULTS", results: [] });
  assert.match((await googleReverseGeocode(point)).label, /Map pin/);
  delete process.env.GOOGLE_MAPS_SERVER_KEY;
  await assert.rejects(googleReverseGeocode(point), /not configured/);
});

test("taxi and package quotes use the Google adapter without trusting client distance or losing pin directions", async (t) => {
  const oldFetch = globalThis.fetch;
  const oldProvider = process.env.MAP_PROVIDER;
  const oldKey = process.env.GOOGLE_MAPS_SERVER_KEY;
  process.env.MAP_PROVIDER = "google";
  process.env.GOOGLE_MAPS_SERVER_KEY = "fixture-private-key";
  const store = new RideStore(":memory:");
  t.after(() => {
    store.close();
    globalThis.fetch = oldFetch;
    if (oldProvider === undefined) delete process.env.MAP_PROVIDER;
    else process.env.MAP_PROVIDER = oldProvider;
    if (oldKey === undefined) delete process.env.GOOGLE_MAPS_SERVER_KEY;
    else process.env.GOOGLE_MAPS_SERVER_KEY = oldKey;
  });
  store.transaction((state) => {
    state.settings.zones = [];
    state.packageSettings.zones = [];
  });
  const delivery = initialState();
  delivery.orders = [];
  delivery.drivers = [];
  const pickup = {
    latitude: 6.8567123,
    longitude: 7.3958123,
    label: "Nsukka fixture pin",
    directions: "Beside the test gate",
  };
  const destination = {
    latitude: 6.4584123,
    longitude: 7.5464123,
    label: "Enugu fixture pin",
    directions: "Use the side entrance",
  };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://routes.googleapis.com/directions/v2:computeRoutes");
    const body = JSON.parse(options.body);
    assert.equal(body.origin.location.latLng.latitude, pickup.latitude);
    return Response.json({
      routes: [
        {
          distanceMeters: 58234,
          duration: "4500s",
          polyline: {
            geoJsonLinestring: {
              type: "LineString",
              coordinates: [
                [pickup.longitude, pickup.latitude],
                [destination.longitude, destination.latitude],
              ],
            },
          },
        },
      ],
    });
  };
  const user = { id: "fixture-google-customer", role: "customer" };
  const taxi = new RideEngine(store, () => delivery);
  const rideQuote = await taxi.quote(user, {
    pickup,
    destination,
    distanceMetres: 1,
    durationSeconds: 1,
  });
  assert.equal(rideQuote.route.distanceMetres, 58234);
  assert.equal(rideQuote.pickup.latitude, pickup.latitude);
  assert.equal(rideQuote.destination.directions, destination.directions);
  const ride = await taxi.create(user, {
    quoteId: rideQuote.id,
    category: "economy",
    paymentMethod: "cash",
    requestId: "google-fixture-taxi",
  });
  assert.equal(ride.pickup.directions, pickup.directions);
  await taxi.action(user, { id: ride.id, action: "cancel" });
  const packages = new PackageEngine(store, () => delivery);
  const quote = await packages.quote(user, {
    pickup,
    destination,
    package: {
      description: "Fixture documents",
      category: "documents",
      size: "small",
      weightKg: 1,
      recipientName: "Fixture recipient",
      recipientPhone: "08011112222",
      acceptedRestrictions: true,
    },
  });
  assert.equal(quote.route.distanceMetres, 58234);
  assert.equal(quote.pickup.directions, pickup.directions);
  const parcel = await packages.create(user, {
    quoteId: quote.id,
    paymentMethod: "cash",
    cashPayer: "recipient",
    requestId: "google-fixture-parcel",
  });
  assert.equal(parcel.destination.longitude, destination.longitude);
  assert.equal(parcel.destination.directions, destination.directions);
});

test("an online driver already at pickup receives the Google zero-distance offer without allowing a zero-length trip", async (t) => {
  const oldFetch = globalThis.fetch;
  const oldProvider = process.env.MAP_PROVIDER;
  const oldKey = process.env.GOOGLE_MAPS_SERVER_KEY;
  process.env.MAP_PROVIDER = "google";
  process.env.GOOGLE_MAPS_SERVER_KEY = "fixture-private-key";
  const store = new RideStore(":memory:");
  t.after(() => {
    store.close();
    globalThis.fetch = oldFetch;
    if (oldProvider === undefined) delete process.env.MAP_PROVIDER;
    else process.env.MAP_PROVIDER = oldProvider;
    if (oldKey === undefined) delete process.env.GOOGLE_MAPS_SERVER_KEY;
    else process.env.GOOGLE_MAPS_SERVER_KEY = oldKey;
  });
  store.transaction((state) => {
    state.settings.zones = [];
  });
  const pickup = {
    latitude: 6.8571123,
    longitude: 7.3961123,
    label: "Public fixture pickup",
  };
  const destination = {
    latitude: 6.4587123,
    longitude: 7.5467123,
    label: "Public fixture destination",
  };
  const delivery = initialState();
  delivery.orders = [];
  delivery.drivers = [delivery.drivers[0]];
  Object.assign(delivery.drivers[0], {
    approved: true,
    online: true,
    suspended: false,
    role: "taxi",
    location: { ...pickup, demo: false, accuracy: 10, updatedAt: Date.now() },
  });
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const a = body.origin.location.latLng;
    const b = body.destination.location.latLng;
    if (a.latitude === b.latitude && a.longitude === b.longitude)
      return Response.json({
        routes: [
          {
            duration: "0s",
            polyline: {
              geoJsonLinestring: {
                type: "LineString",
                coordinates: [[a.longitude, a.latitude]],
              },
            },
          },
        ],
      });
    return Response.json({
      routes: [
        {
          distanceMeters: 58000,
          duration: "4200s",
          polyline: {
            geoJsonLinestring: {
              type: "LineString",
              coordinates: [
                [a.longitude, a.latitude],
                [b.longitude, b.latitude],
              ],
            },
          },
        },
      ],
    });
  };
  const engine = new RideEngine(store, () => delivery);
  const user = { id: "fixture-new-customer", role: "customer" };
  const quote = await engine.quote(user, { pickup, destination });
  const ride = await engine.create(user, {
    quoteId: quote.id,
    category: "economy",
    paymentMethod: "cash",
    requestId: "same-pickup-offer",
  });
  const partner = {
    id: "fixture-driver",
    driverId: delivery.drivers[0].id,
    role: "partner",
  };
  const offer = engine.view(partner).rides.find((item) => item.id === ride.id);
  assert.equal(offer.status, "SEARCHING_DRIVER");
  assert.equal(offer.driverId, partner.driverId);
  assert.equal(offer.approach.durationSeconds, 0);
  assert.equal(offer.approach.distanceMetres, 0);
  assert.equal(offer.pin, undefined);
  assert(offer.offerExpiresAt > Date.now());
  await engine.action(partner, { id: ride.id, action: "accept" });
  assert.equal(
    engine.view(user).rides.find((item) => item.id === ride.id).status,
    "DRIVER_ASSIGNED",
  );
  await assert.rejects(
    engine.quote(user, { pickup, destination: pickup }),
    /No Google driving route/,
  );
});
