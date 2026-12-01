import { randomUUID } from "node:crypto";

// Signaling only: room access and microphone grants remain in each service API.
export function createCallSignaling({
  io,
  authentication,
  prefix,
  idKey,
  find,
  allowed,
}) {
  const ringing = new Map();
  function incoming(user) {
    const result = [];
    for (const [id, call] of ringing) {
      const booking = find(id);
      if (
        !booking ||
        call.expiresAt <= Date.now() ||
        !allowed(booking, { id: booking.customerId, role: "customer" })
      ) {
        ringing.delete(id);
        continue;
      }
      if (call.callerId !== user.id && allowed(booking, user)) {
        const { callerId, ...visible } = call;
        result.push(visible);
      }
    }
    return result;
  }
  function start(booking, user, answering) {
    if (answering) {
      ringing.delete(booking.id);
      return;
    }
    ringing.set(booking.id, {
      id: randomUUID(),
      [idKey]: booking.id,
      callerId: user.id,
      from: user.name,
      expiresAt: Date.now() + 60000,
    });
    for (const socket of io.sockets.sockets.values()) {
      const recipient = authentication.userForToken(socket.data.token);
      if (recipient && recipient.id !== user.id && allowed(booking, recipient)) {
        socket.emit(
          `${prefix}:incoming-call`,
          incoming(recipient).find((call) => call[idKey] === booking.id),
        );
      }
    }
  }
  function end(booking, reason = "ended") {
    reason = ["declined", "cancelled", "ended", "failed"].includes(reason)
      ? reason
      : "ended";
    ringing.delete(booking.id);
    for (const socket of io.sockets.sockets.values()) {
      const recipient = authentication.userForToken(socket.data.token);
      if (recipient && allowed(booking, recipient))
        socket.emit(`${prefix}:call-ended`, { [idKey]: booking.id, reason });
    }
  }
  return { incoming, start, end };
}
