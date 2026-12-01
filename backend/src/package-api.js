import { canContactOrder } from "./order-communications.js";
import { publicError } from "./http-errors.js";
import { canCommunicate as canRideCommunicate } from "./ride-engine.js";
import { randomUUID, createHmac } from "node:crypto";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { searchPlaces } from "./ride-providers.js";
import { coordinates } from "./ride-providers.js";
import { drivingRoute } from "./ride-providers.js";
import { googleReverseGeocode } from "./google-maps.js";
import { createCallSignaling } from "./call-signaling.js";
import {
  packageAccepted,
  packageClosed,
  packageTarget,
  canPackageCommunicate,
} from "./package-rules.js";

export function createPackageApi({
  io,
  authentication,
  engine,
  enqueue,
  notify,
  manageRider,
}) {
  const attempts = new Map();
  const rooms = new Map();
  const signaling = createCallSignaling({
    io,
    authentication,
    prefix: "package",
    idKey: "deliveryId",
    find: (id) => engine.store.read().packages.find((item) => item.id === id),
    allowed: canPackageCommunicate,
  });
  const roomName = (delivery) =>
    `package-${delivery.id}-${Date.parse(delivery.timestamps.RIDER_ASSIGNED) || 0}`;
  const callsConfigured = Boolean(
    process.env.LIVEKIT_URL &&
    process.env.LIVEKIT_API_KEY &&
    process.env.LIVEKIT_API_SECRET,
  );
  const roomService = callsConfigured
    ? new RoomServiceClient(
        (process.env.LIVEKIT_INTERNAL_URL || process.env.LIVEKIT_URL).replace(
          /^ws/,
          "http",
        ),
        process.env.LIVEKIT_API_KEY,
        process.env.LIVEKIT_API_SECRET,
      )
    : null;
  const limit = (user, kind, maximum = 60) => {
    const key = `${user.id}:${kind}`;
    const now = Date.now();
    const previous = attempts.get(key);
    const bucket =
      previous && now - previous.at < 60000 ? previous : { at: now, count: 0 };
    if (++bucket.count > maximum) {
      const error = new Error("Too many package requests. Try again in a minute.");
      error.status = 429;
      throw error;
    }
    attempts.set(key, bucket);
  };
  const socketUser = (socket) => {
    const user = authentication.userForToken(socket.data.token);
    if (!user) {
      socket.disconnect(true);
      throw new Error("Session expired");
    }
    return user;
  };

  function discovery(socket) {
    if (!socket.data.packageDiscovery) return;
    const points = engine
      .discovery(socket.data.packageDiscovery)
      .map(({ sourceId, ...point }) => ({
        ...point,
        id: createHmac("sha256", socket.data.token)
          .update(`package:${sourceId}`)
          .digest("hex")
          .slice(0, 16),
      }));
    socket.emit("package:nearby", points);
  }

  io.on("connection", (socket) => {
    socket.emit("package:snapshot", {
      ...engine.view(socket.data.user),
      callsConfigured,
      incomingCalls: signaling.incoming(socket.data.user),
    });
    socket.on("package:discover", (payload, ack) => {
      try {
        const user = socketUser(socket);
        if (user.role !== "customer") throw new Error("Customer account required");
        limit(user, "discover", 30);
        if (payload) engine.discovery(payload);
        socket.data.packageDiscovery = payload || null;
        discovery(socket);
        ack?.({ success: true });
      } catch (error) {
        ack?.({ error: publicError(error, "Socket event").message });
      }
    });
    socket.on("package:message", async (payload, ack) => {
      try {
        const user = socketUser(socket);
        limit(user, "message", 30);
        const message = await enqueue(() => engine.message(socketUser(socket), payload));
        notify();
        ack?.({ message });
      } catch (error) {
        ack?.({ error: publicError(error, "Socket event").message });
      }
    });
  });

  function broadcast() {
    for (const socket of io.sockets.sockets.values()) {
      const user = authentication.userForToken(socket.data.token);
      if (!user) continue;
      socket.emit("package:snapshot", {
        ...engine.view(user),
        callsConfigured,
        incomingCalls: signaling.incoming(user),
      });
      discovery(socket);
    }
    if (roomService && rooms.size)
      for (const [name, id] of rooms) {
        const delivery = engine.store
          .read()
          .packages.find((delivery) => delivery.id === id);
        if (
          !delivery ||
          packageClosed(delivery) ||
          !packageAccepted(delivery) ||
          roomName(delivery) !== name
        ) {
          rooms.delete(name);
          roomService
            .deleteRoom(name)
            .catch((error) => console.error("Package call close:", error.message));
        }
      }
  }

  async function voice(user, payload) {
    const delivery = engine.store
      .read()
      .packages.find((delivery) => delivery.id === payload.deliveryId);
    if (!delivery || !canPackageCommunicate(delivery, user))
      throw new Error(
        "Calls are available only to the assigned rider and customer during this delivery",
      );
    if (!callsConfigured) throw new Error("LiveKit voice calling is not configured");
    const token = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      { identity: user.id, name: user.name, ttl: "5m" },
    );
    const name = roomName(delivery);
    rooms.set(name, delivery.id);
    token.addGrant({
      roomJoin: true,
      room: name,
      canPublish: true,
      canSubscribe: true,
      canPublishSources: [TrackSource.MICROPHONE],
    });
    signaling.start(delivery, user, payload.answering);
    return { url: process.env.LIVEKIT_URL, token: await token.toJwt() };
  }

  async function upload(user, payload) {
    const purpose = payload.purpose || "package";
    if (!["package", "pickup", "proof", "profile"].includes(purpose))
      throw new Error("Invalid photo purpose");
    const data =
      typeof payload.dataUrl === "string"
        ? payload.dataUrl.match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/)
        : null;
    if (!data) throw new Error("Upload a JPEG or PNG photo");
    const bytes = Buffer.from(data[2], "base64");
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const png = bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (
      bytes.length > 1000000 ||
      bytes.length < 20 ||
      !(data[1] === "image/jpeg" ? jpeg : png)
    )
      throw new Error("Photo must be a valid JPEG/PNG no larger than 1 MB");
    const delivery = payload.deliveryId
      ? engine.store
          .read()
          .packages.find((delivery) => delivery.id === payload.deliveryId)
      : null;
    if (purpose === "package" && (user.role !== "customer" || delivery))
      throw new Error("Only customers can upload a new package photo");
    if (purpose === "profile" && (user.role !== "partner" || delivery))
      throw new Error("Only partners can upload their own profile photo");
    if (
      ["pickup", "proof"].includes(purpose) &&
      (!delivery ||
        user.role !== "partner" ||
        delivery.riderId !== user.driverId ||
        (purpose === "pickup"
          ? delivery.status !== "RIDER_ARRIVED"
          : delivery.status !== "ARRIVED_AT_DESTINATION"))
    )
      throw new Error(
        "Upload proof only for your assigned delivery at the correct stage",
      );
    const id = randomUUID();
    const database = engine.store.database;
    database
      .prepare(
        "DELETE FROM package_photos WHERE delivery_id IS NULL AND purpose <> 'profile' AND created_at < ?",
      )
      .run(new Date(Date.now() - 86400000).toISOString());
    const count = database
      .prepare(
        "SELECT COUNT(*) AS count FROM package_photos WHERE owner_id=? AND (delivery_id IS ? OR delivery_id=?)",
      )
      .get(user.id, delivery?.id || null, delivery?.id || null).count;
    if (count >= 10) throw new Error("Photo limit reached for this booking/account");
    database
      .prepare("INSERT INTO package_photos VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        id,
        user.id,
        delivery?.id || null,
        purpose,
        data[1],
        bytes,
        new Date().toISOString(),
      );
    if (purpose === "profile")
      await manageRider(user, {
        id: user.driverId,
        profilePhoto: `/api/packages/photos/${id}`,
      });
    return { id, url: `/api/packages/photos/${id}`, purpose };
  }

  function photo(user, id) {
    const row = engine.store.database
      .prepare("SELECT * FROM package_photos WHERE id=?")
      .get(id);
    if (!row) return null;
    const state = engine.store.read();
    const delivery = state.packages.find((delivery) => delivery.id === row.delivery_id);
    const profileOwner =
      row.purpose === "profile"
        ? engine
            .deliveryState()
            .drivers.find((rider) => rider.profilePhoto === `/api/packages/photos/${id}`)
        : null;
    const allowed =
      user.role === "admin" ||
      row.owner_id === user.id ||
      (delivery &&
        (delivery.customerId === user.id ||
          (user.role === "partner" && delivery.riderId === user.driverId))) ||
      (profileOwner &&
        state.packages.some(
          (delivery) =>
            delivery.riderId === profileOwner.id &&
            delivery.customerId === user.id &&
            packageAccepted(delivery) &&
            !packageClosed(delivery),
        ));
    const acceptedTaxiPhoto =
      profileOwner &&
      state.rides.some(
        (ride) =>
          ride.driverId === profileOwner.id &&
          ride.customerId === user.id &&
          canRideCommunicate(ride, user),
      );
    const acceptedErrandPhoto =
      profileOwner &&
      engine
        .deliveryState()
        .orders.some(
          (order) =>
            order.type === "errand" &&
            order.driverId === profileOwner.id &&
            canContactOrder(order, user),
        );
    return allowed || acceptedTaxiPhoto || acceptedErrandPhoto ? row : null;
  }

  async function handle(user, action, payload = {}, sessionValid = () => true) {
    if (!sessionValid()) throw new Error("Session expired. Please log in again.");
    limit(user, action, action === "places" ? 15 : action === "photo" ? 12 : 60);
    if (action === "places") return { places: await searchPlaces(payload.query) };
    if (action === "reverse") return googleReverseGeocode(coordinates(payload));
    if (action === "route")
      return drivingRoute(coordinates(payload.pickup), coordinates(payload.destination));
    if (action === "quote") return engine.quote(user, payload);
    if (action === "call-token") return voice(user, payload);
    if (action === "call-end") {
      const delivery = engine.store
        .read()
        .packages.find((item) => item.id === payload.deliveryId);
      if (!delivery || !canPackageCommunicate(delivery, user))
        throw new Error("Active delivery access required");
      signaling.end(delivery, payload.reason);
      const name = roomName(delivery);
      rooms.delete(name);
      await roomService?.deleteRoom(name).catch(() => {});
      return { success: true };
    }
    let result;
    if (action === "create") result = await engine.create(user, payload, sessionValid);
    else if (action === "action")
      result = await engine.action(user, payload, sessionValid);
    else
      result = await enqueue(async () => {
        if (!sessionValid()) throw new Error("Session expired");
        if (action === "settings") return engine.configure(user, payload);
        if (action === "message") return engine.message(user, payload);
        if (action === "photo") return upload(user, payload);
        if (action === "rider") {
          if (user.role !== "admin") throw new Error("Admin access required");
          return manageRider(user, payload);
        }
        throw new Error("Unknown package API");
      });
    notify();
    return result;
  }

  let refreshing = false;
  setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      await engine.reconcile();
      for (const saved of engine.store
        .read()
        .packages.filter(
          (delivery) => !packageClosed(delivery) && packageAccepted(delivery),
        )) {
        const rider = engine
          .deliveryState()
          .drivers.find((rider) => rider.id === saved.riderId);
        if (
          !rider?.location ||
          rider.location.demo ||
          Date.now() - rider.location.updatedAt > 120000
        )
          continue;
        try {
          const route = await engine.route(rider.location, packageTarget(saved), {
            allowZeroDistance: true,
          });
          await engine.commit((state) => {
            const delivery = state.packages.find((delivery) => delivery.id === saved.id);
            if (
              !packageClosed(delivery) &&
              delivery.riderId === saved.riderId &&
              delivery.status === saved.status &&
              delivery.returnStatus === saved.returnStatus
            )
              delivery.approach = route;
          });
        } catch {
          /* Retain a timestamped last route, never invent travel updates. */
        }
      }
      broadcast();
    } catch (error) {
      console.error("Package dispatch:", error.message);
    } finally {
      refreshing = false;
    }
  }, 5000).unref();
  return { handle, broadcast, photo, callsConfigured, incomingCalls: signaling.incoming };
}
