import { randomUUID } from "node:crypto";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { adminError, adminRoles } from "./admin-security.js";

export class SupportCommunications {
  constructor({ db, security, customerIo, customerUser = () => null, adminIo, notify }) {
    this.db = db;
    this.security = security;
    this.customerIo = customerIo;
    this.customerUser = customerUser;
    this.adminIo = adminIo;
    this.notify = notify;
    this.rooms = new Map();
    this.attempts = new Map();
    this.configured = Boolean(
      process.env.LIVEKIT_URL &&
      process.env.LIVEKIT_API_KEY &&
      process.env.LIVEKIT_API_SECRET,
    );
    this.service = this.configured
      ? new RoomServiceClient(
          (process.env.LIVEKIT_INTERNAL_URL || process.env.LIVEKIT_URL).replace(
            /^ws/,
            "http",
          ),
          process.env.LIVEKIT_API_KEY,
          process.env.LIVEKIT_API_SECRET,
        )
      : null;
  }
  ticket(id) {
    for (const row of this.db
      .prepare("SELECT user_id, document FROM customer_profiles")
      .all()) {
      const ticket = (JSON.parse(row.document).tickets || []).find(
        (ticket) => ticket.id === id,
      );
      if (!ticket) continue;
      const metadata = this.db
        .prepare(
          "SELECT document FROM admin_records WHERE collection='support-metadata' AND id=?",
        )
        .get(id);
      return {
        ...ticket,
        userId: row.user_id,
        ...(metadata ? JSON.parse(metadata.document) : {}),
      };
    }
    throw adminError("Support ticket not found.", 404);
  }
  limit(viewer, action, maximum) {
    const now = Date.now();
    for (const [key, bucket] of this.attempts)
      if (bucket.until < now) this.attempts.delete(key);
    const key = `${viewer.userId}:${action}`;
    const bucket = this.attempts.get(key) || { count: 0, until: now + 60000 };
    this.attempts.set(key, bucket);
    if (++bucket.count > maximum)
      throw adminError("Too many support requests. Try again in a minute.", 429);
  }
  authorize(viewer, id, write = false) {
    const ticket = this.ticket(id);
    if (viewer.kind === "user") {
      if (ticket.userId !== viewer.userId)
        throw adminError("Support ticket not found.", 404);
    } else {
      this.security.require(viewer, "support");
      if (
        ticket.assignee !== viewer.userId &&
        !viewer.permissions?.includes("support.disputes.manage")
      )
        throw adminError(
          "This conversation is available only to the assigned support administrator.",
        );
    }
    if (write && ticket.status !== "OPEN")
      throw adminError("This support ticket is closed.", 400);
    return ticket;
  }
  thread(viewer, id) {
    const ticket = this.authorize(viewer, id);
    const messages = this.db
      .prepare("SELECT document FROM support_messages WHERE ticket_id=? ORDER BY rowid")
      .all(id)
      .map((row) => JSON.parse(row.document));
    return {
      ticket:
        viewer.kind === "user"
          ? { id: ticket.id, status: ticket.status, assigned: Boolean(ticket.assignee) }
          : ticket,
      messages,
      callsConfigured: this.configured,
      canReply:
        ticket.status === "OPEN" &&
        (viewer.kind === "user" || ticket.assignee === viewer.userId),
    };
  }
  view(viewer) {
    const profile = this.db
      .prepare("SELECT document FROM customer_profiles WHERE user_id=?")
      .get(viewer.userId);
    const tickets = profile ? JSON.parse(profile.document).tickets || [] : [];
    const ids = new Set(tickets.map((ticket) => ticket.id));
    return {
      messages: this.db
        .prepare("SELECT document FROM support_messages ORDER BY rowid")
        .all()
        .map((row) => JSON.parse(row.document))
        .filter((message) => ids.has(message.ticketId)),
      assignments: tickets.map((ticket) => ({
        id: ticket.id,
        assigned: Boolean(this.ticket(ticket.id).assignee),
      })),
      callsConfigured: this.configured,
    };
  }
  message(viewer, payload) {
    this.limit(viewer, "message", 60);
    const ticket = this.authorize(viewer, payload.ticketId, true);
    if (
      typeof payload.body !== "string" ||
      !payload.body.trim() ||
      payload.body.length > 1000 ||
      typeof payload.requestId !== "string" ||
      !/^[A-Za-z0-9-]{8,100}$/.test(payload.requestId)
    )
      throw adminError("A message and retry key are required.", 400);
    const previous = this.db
      .prepare("SELECT document FROM support_messages WHERE sender_id=? AND request_id=?")
      .get(viewer.userId, payload.requestId);
    if (previous) {
      const saved = JSON.parse(previous.document);
      if (saved.ticketId !== ticket.id || saved.body !== payload.body.trim())
        throw adminError("Retry key already belongs to another message.", 409);
      return saved;
    }
    const message = {
      id: randomUUID(),
      ticketId: ticket.id,
      senderId: viewer.userId,
      senderRole: viewer.kind === "user" ? "CUSTOMER" : "SUPPORT",
      body: payload.body.trim(),
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare("INSERT INTO support_messages VALUES (?, ?, ?, ?, ?)")
      .run(
        message.id,
        ticket.id,
        viewer.userId,
        payload.requestId,
        JSON.stringify(message),
      );
    this.security.audit(viewer.userId, "SUPPORT_MESSAGE_SENT", ticket.id, {
      messageId: message.id,
    });
    this.notify();
    return message;
  }
  async callToken(viewer, payload) {
    this.limit(viewer, "call", 12);
    const ticket = this.authorize(viewer, payload.ticketId, true);
    if (!this.configured)
      throw adminError("LiveKit voice calling is not configured.", 503);
    const staff = this.security.staff(ticket.assignee);
    if (!staff?.active || !adminRoles[staff.role]?.includes("support"))
      throw adminError("An active support administrator must be assigned first.", 400);
    const room = `support-${ticket.id}-${ticket.assignee}`;
    const token = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      {
        identity: viewer.userId,
        name: viewer.name || (viewer.kind === "user" ? "Customer" : "Support"),
        ttl: "5m",
      },
    );
    token.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
      canPublishSources: [TrackSource.MICROPHONE],
    });
    const signed = await token.toJwt();
    if (viewer.sessionValid && !viewer.sessionValid())
      throw adminError("Session expired.", 401);
    const previous = this.rooms.get(room);
    this.rooms.set(room, {
      ticketId: ticket.id,
      assignee: ticket.assignee,
      participants: [
        ...(previous?.participants || []),
        ...(viewer.sessionValid ? [viewer.sessionValid] : []),
      ],
    });
    if (!payload.answering) {
      if (viewer.kind === "staff") {
        for (const socket of this.customerIo()?.sockets.sockets.values() || [])
          if (this.customerUser(socket)?.id === ticket.userId)
            socket.emit("support:incoming-call", {
              ticketId: ticket.id,
              from: "RushBox Support",
            });
      } else {
        for (const socket of this.adminIo()?.sockets.sockets.values() || [])
          if (this.security.session(socket.data.token)?.userId === ticket.assignee)
            socket.emit("support:incoming-call", {
              ticketId: ticket.id,
              from: viewer.name || "Customer",
            });
      }
    }
    this.security.audit(viewer.userId, "SUPPORT_CALL_TOKEN_ISSUED", ticket.id);
    return { token: signed, url: process.env.LIVEKIT_URL };
  }
  cleanup() {
    for (const [room, grant] of this.rooms) {
      let valid = false;
      try {
        const ticket = this.ticket(grant.ticketId);
        const staff = this.security.staff(grant.assignee);
        valid =
          ticket.status === "OPEN" &&
          ticket.assignee === grant.assignee &&
          staff?.active &&
          adminRoles[staff.role]?.includes("support") &&
          (grant.participants || []).every((valid) => valid());
      } catch {}
      if (!valid) {
        this.rooms.delete(room);
        this.service?.deleteRoom(room).catch(() => {});
      }
    }
  }
}
