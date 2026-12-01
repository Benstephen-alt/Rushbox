import { allowedOrigin } from "./deployment.js";
import { createRideSharing } from "./ride-sharing.js";
import { publicError } from "./http-errors.js";
import { Server } from "socket.io";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { canCommunicate, finished } from "./ride-engine.js";
import { searchPlaces } from "./ride-providers.js";
import { coordinates } from "./ride-providers.js";
import { googleReverseGeocode } from "./google-maps.js";
import { tokenFromRequest } from "./auth.js";
import { createHmac, randomUUID } from "node:crypto";
import { mobileAutocomplete, mobilePlaceDetails } from "./mobile-places.js";

export function createRideApi(
  server,
  authentication,
  engine,
  enqueue,
  notify,
  manageDriver,
  validCustomer,
) {
  const buckets = new Map();
  const callRooms = new Map();
  const ringing = new Map();

  function incomingCalls(user) {
    const rides = engine.store.read().rides;
    const incoming = [];
    for (const [rideId, call] of ringing) {
      const ride = rides.find((item) => item.id === rideId);
      if (!ride || finished(ride) || call.expiresAt <= Date.now()) {
        ringing.delete(rideId);
        continue;
      }
      if (call.callerId !== user.id && canCommunicate(ride, user)) {
        const { callerId, ...event } = call;
        incoming.push(event);
      }
    }
    return incoming;
  }
  const roomName = (ride) =>
    `ride-${ride.id}-${Date.parse(ride.timestamps.DRIVER_ASSIGNED) || 0}`;
  const roomService =
    process.env.LIVEKIT_URL &&
    process.env.LIVEKIT_API_KEY &&
    process.env.LIVEKIT_API_SECRET
      ? new RoomServiceClient(
          (process.env.LIVEKIT_INTERNAL_URL || process.env.LIVEKIT_URL).replace(
            /^ws/,
            "http",
          ),
          process.env.LIVEKIT_API_KEY,
          process.env.LIVEKIT_API_SECRET,
        )
      : null;
  const limit = (user, action, maximum = 60) => {
    const key = `${user.id}:${action}`;
    const now = Date.now();
    const bucket = buckets.get(key) || { start: now, count: 0 };
    if (now - bucket.start > 60000) {
      bucket.start = now;
      bucket.count = 0;
    }
    if (++bucket.count > maximum) {
      const error = new Error("Too many requests. Please wait a minute.");
      error.status = 429;
      throw error;
    }
    buckets.set(key, bucket);
  };

  const io = new Server(server, {
    transports: ["websocket"],
    maxHttpBufferSize: 20000,
    allowRequest: (request, callback) => {
      try {
        const sameOrigin = allowedOrigin(request);
        callback(
          null,
          sameOrigin && Boolean(authentication.userForToken(tokenFromRequest(request))),
        );
      } catch {
        callback(null, false);
      }
    },
  });
  io.use((socket, next) => {
    const token = tokenFromRequest(socket.request);
    const user = authentication.userForToken(token);
    if (!user) return next(new Error("Please log in"));
    socket.data = { token, user };
    next();
  });

  function userForSocket(socket) {
    const user = authentication.userForToken(socket.data.token);
    if (!user) {
      socket.disconnect(true);
      throw new Error("Session expired");
    }
    return user;
  }

  async function callToken(user, payload) {
    const ride = engine.store.read().rides.find((ride) => ride.id === payload.rideId);
    if (!ride || !canCommunicate(ride, user))
      throw new Error("Calls are available only during your accepted ride");
    if (
      !process.env.LIVEKIT_URL ||
      !process.env.LIVEKIT_API_KEY ||
      !process.env.LIVEKIT_API_SECRET
    )
      throw new Error("Voice calls are not configured on this server");
    const token = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      { identity: user.id, name: user.name, ttl: "5m" },
    );
    const name = roomName(ride);
    callRooms.set(name, ride.id);
    token.addGrant({
      roomJoin: true,
      room: name,
      canPublish: true,
      canSubscribe: true,
      canPublishSources: [TrackSource.MICROPHONE],
    });
    if (payload.answering) ringing.delete(ride.id);
    else
      ringing.set(ride.id, {
        id: randomUUID(),
        rideId: ride.id,
        callerId: user.id,
        from: user.name,
        expiresAt: Date.now() + 60000,
      });
    for (const socket of io.sockets.sockets.values()) {
      const recipient = authentication.userForToken(socket.data.token);
      if (
        !payload.answering &&
        recipient &&
        recipient.id !== user.id &&
        canCommunicate(ride, recipient)
      )
        socket.emit(
          "ride:incoming-call",
          incomingCalls(recipient).find((call) => call.rideId === ride.id),
        );
    }
    return { token: await token.toJwt(), url: process.env.LIVEKIT_URL };
  }

  io.on("connection", (socket) => {
    const heartbeat = setInterval(() => {
      if (!authentication.userForToken(socket.data.token)) socket.disconnect(true);
    }, 15000);
    socket.on("disconnect", () => clearInterval(heartbeat));
    socket.on("ride:discover", (payload, ack) => {
      try {
        const user = userForSocket(socket);
        if (user.role !== "customer") throw new Error("Customer account required");
        limit(user, "discovery", 30);
        if (!payload) socket.data.discovery = null;
        else {
          engine.discovery(payload.pickup, payload.category);
          socket.data.discovery = payload;
        }
        publishDiscovery(socket);
        ack?.({ success: true });
      } catch (error) {
        ack?.({ error: publicError(error, "Socket event").message });
      }
    });
    socket.on("ride:message", async (payload, ack) => {
      try {
        const user = userForSocket(socket);
        limit(user, "message", 30);
        const message = await enqueue(() =>
          engine.message(userForSocket(socket), payload),
        );
        broadcast();
        ack?.({ message });
      } catch (error) {
        ack?.({ error: publicError(error, "Socket event").message });
      }
    });
    socket.emit("ride:snapshot", engine.view(socket.data.user));
  });

  function publishDiscovery(socket) {
    if (!socket.data.discovery) return;
    const { pickup, category } = socket.data.discovery;
    const nearby = engine.discovery(pickup, category).map(({ sourceId, ...point }) => ({
      ...point,
      id: createHmac("sha256", socket.data.token)
        .update(sourceId)
        .digest("hex")
        .slice(0, 16),
    }));
    socket.emit("ride:nearby", nearby);
  }

  function broadcast() {
    if (roomService && callRooms.size) {
      const rides = engine.store.read().rides;
      for (const [name, id] of callRooms) {
        const ride = rides.find((ride) => ride.id === id);
        if (
          !ride ||
          finished(ride) ||
          ride.status === "SEARCHING_DRIVER" ||
          roomName(ride) !== name
        ) {
          callRooms.delete(name);
          roomService
            .deleteRoom(name)
            .catch((error) =>
              console.error("Could not close ended ride call:", error.message),
            );
        }
      }
    }
    for (const socket of io.sockets.sockets.values()) {
      const user = authentication.userForToken(socket.data.token);
      if (!user) {
        socket.disconnect(true);
        continue;
      }
      socket.emit("ride:snapshot", engine.view(user));
      publishDiscovery(socket);
    }
  }

  const sharing = createRideSharing(engine);
  async function handle(user, path, payload = {}, sessionValid = () => true) {
    if (!user) throw new Error("Please log in");
    if (!sessionValid()) throw new Error("Session expired. Please log in again.");
    limit(
      user,
      path,
      ["places", "autocomplete", "place-details"].includes(path) ? 30 : 60,
    );
    if (["autocomplete", "place-details"].includes(path)) {
      if (user.role !== "customer") throw new Error("Customer account required");
      return path === "autocomplete"
        ? mobileAutocomplete(payload)
        : mobilePlaceDetails(payload);
    }
    if (path === "places") return { places: await searchPlaces(payload.query) };
    if (path === "reverse") return googleReverseGeocode(coordinates(payload));
    if (path === "quote") return engine.quote(user, payload);
    if (path === "feedback") return engine.feedback(user, payload, sessionValid);
    if (["share", "share-revoke"].includes(path))
      return enqueue(async () => {
        if (!sessionValid()) throw new Error("Session expired");
        return path === "share"
          ? sharing.create(user, payload.rideId)
          : sharing.revoke(user, payload.rideId);
      });
    if (path === "call-token") return callToken(user, payload);
    if (path === "call-end") {
      const ride = engine.store.read().rides.find((item) => item.id === payload.rideId);
      if (!ride || !canCommunicate(ride, user))
        throw new Error("Active ride access required");
      ringing.delete(ride.id);
      for (const socket of io.sockets.sockets.values()) {
        const recipient = authentication.userForToken(socket.data.token);
        if (recipient && canCommunicate(ride, recipient))
          socket.emit("ride:call-ended", {
            rideId: ride.id,
            reason: ["declined", "cancelled", "ended", "failed"].includes(payload.reason)
              ? payload.reason
              : "ended",
          });
      }
      const name = roomName(ride);
      callRooms.delete(name);
      await roomService?.deleteRoom(name).catch(() => {});
      return { success: true };
    }
    let result;
    if (!sessionValid()) throw new Error("Session expired. Please log in again.");
    if (path === "create") result = await engine.create(user, payload, sessionValid);
    else if (path === "action") result = await engine.action(user, payload, sessionValid);
    else
      result = await enqueue(async () => {
        if (!sessionValid()) throw new Error("Session expired. Please log in again.");
        if (path === "message") return engine.message(user, payload);
        if (path === "settings") return engine.settings(user, payload);
        if (path === "driver") {
          if (user.role !== "admin") throw new Error("Admin access required");
          return manageDriver(user, payload);
        }
        if (path === "wallet-credit") {
          if (!validCustomer(payload.customerId))
            throw new Error("Customer account not found");
          return engine.credit(user, payload);
        }
        throw new Error("Unknown ride API");
      });
    broadcast();
    notify();
    return result;
  }

  // Road ETA is refreshed from actual driver GPS, never from extrapolated positions.
  let refreshing = false;
  const timer = setInterval(async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      await engine.reconcile();
      for (const ride of engine.store
        .read()
        .rides.filter((ride) => !finished(ride) && ride.driverId)) {
        const driver = engine
          .deliveryState()
          .drivers.find((driver) => driver.id === ride.driverId);
        if (
          !driver?.location ||
          driver.location.demo ||
          Date.now() - driver.location.updatedAt > 120000
        )
          continue;
        try {
          const target = ride.status === "TRIP_STARTED" ? ride.destination : ride.pickup;
          const approach = await engine.route(driver.location, target, {
            allowZeroDistance: true,
          });
          await engine.commit((state) => {
            const current = state.rides.find((current) => current.id === ride.id);
            if (
              !finished(current) &&
              current.driverId === ride.driverId &&
              current.status === ride.status
            )
              current.approach = approach;
          });
        } catch {
          /* Keep the previous route with its timestamp when routing is unavailable. */
        }
      }
      broadcast();
    } catch (error) {
      console.error("Ride update:", error.message);
    } finally {
      refreshing = false;
    }
  }, 5000);
  timer.unref();
  return {
    handle,
    broadcast,
    io,
    incomingCalls,
    callConfigured: Boolean(
      process.env.LIVEKIT_URL &&
      process.env.LIVEKIT_API_KEY &&
      process.env.LIVEKIT_API_SECRET,
    ),
  };
}
