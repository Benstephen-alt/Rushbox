import { randomUUID } from "node:crypto";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { createCallSignaling } from "./call-signaling.js";

export const canContactOrder = (order, user) =>
  order &&
  ["accepted", "at_pickup", "in_progress"].includes(order.status) &&
  (order.customerId === user.id ||
    (user.role === "partner" && order.driverId === user.driverId));

export function createOrderCommunications({
  store,
  getState,
  io,
  authentication,
  enqueue,
  notify,
}) {
  const configured = Boolean(
    process.env.LIVEKIT_URL &&
    process.env.LIVEKIT_API_KEY &&
    process.env.LIVEKIT_API_SECRET,
  );
  const rooms = new Map();
  const signaling = createCallSignaling({
    io,
    authentication,
    prefix: "order",
    idKey: "orderId",
    find: (id) => getState().orders.find((order) => order.id === id),
    allowed: canContactOrder,
  });
  const service = configured
    ? new RoomServiceClient(
        (process.env.LIVEKIT_INTERNAL_URL || process.env.LIVEKIT_URL).replace(
          /^ws/,
          "http",
        ),
        process.env.LIVEKIT_API_KEY,
        process.env.LIVEKIT_API_SECRET,
      )
    : null;
  const roomName = (order) => `order-${order.id}-${order.driverId}`;
  const messages = () =>
    store.database
      .prepare("SELECT document FROM order_messages")
      .all()
      .map((row) => JSON.parse(row.document));
  const allowed = (user, id) => {
    const order = getState().orders.find(
      (order) => order.id === id && ["food", "errand"].includes(order.type),
    );
    if (!canContactOrder(order, user))
      throw new Error(
        "Communication is available only to the customer and assigned partner during an accepted delivery",
      );
    return order;
  };
  function view(user) {
    const ids = new Set(
      getState()
        .orders.filter((order) => canContactOrder(order, user))
        .map((order) => order.id),
    );
    return {
      messages: messages().filter((message) => ids.has(message.orderId)),
      callsConfigured: configured,
      incomingCalls: signaling.incoming(user),
    };
  }
  async function handle(user, action, payload, sessionValid = () => true) {
    if (!sessionValid()) throw new Error("Session expired");
    if (action === "call-end") {
      const order = allowed(user, payload.orderId);
      signaling.end(order, payload.reason);
      const name = roomName(order);
      rooms.delete(name);
      await service?.deleteRoom(name).catch(() => {});
      return { success: true };
    }
    if (action === "message")
      return enqueue(() => {
        if (!sessionValid()) throw new Error("Session expired");
        allowed(user, payload.orderId);
        if (
          typeof payload.body !== "string" ||
          !payload.body.trim() ||
          payload.body.length > 500 ||
          typeof payload.requestId !== "string" ||
          payload.requestId.length > 100 ||
          !payload.requestId
        )
          throw new Error("Message and retry ID are required");
        const previous = store.database
          .prepare(
            "SELECT document FROM order_messages WHERE sender_id=? AND request_id=?",
          )
          .get(user.id, payload.requestId);
        if (previous) return JSON.parse(previous.document);
        const message = {
          id: randomUUID(),
          orderId: payload.orderId,
          senderId: user.id,
          senderRole: user.role,
          body: payload.body.trim(),
          createdAt: new Date().toISOString(),
        };
        store.database
          .prepare("INSERT INTO order_messages VALUES (?, ?, ?, ?, ?)")
          .run(
            message.id,
            payload.requestId,
            user.id,
            payload.orderId,
            JSON.stringify(message),
          );
        notify();
        return message;
      });
    if (action !== "call-token")
      throw new Error("Unknown delivery communication operation");
    const order = allowed(user, payload.orderId);
    if (!configured) throw new Error("LiveKit voice calling is not configured");
    const room = roomName(order);
    rooms.set(room, order.id);
    const token = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      { identity: user.id, name: user.name, ttl: "5m" },
    );
    token.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
      canPublishSources: [TrackSource.MICROPHONE],
    });
    signaling.start(order, user, payload.answering);
    return { token: await token.toJwt(), url: process.env.LIVEKIT_URL };
  }
  function cleanup() {
    if (!service) return;
    for (const [name, id] of rooms) {
      const order = getState().orders.find((order) => order.id === id);
      if (
        !order ||
        !["accepted", "at_pickup", "in_progress"].includes(order.status) ||
        roomName(order) !== name
      ) {
        rooms.delete(name);
        service
          .deleteRoom(name)
          .catch((error) => console.error("Delivery call cleanup:", error.message));
      }
    }
  }
  return { handle, view, cleanup };
}
