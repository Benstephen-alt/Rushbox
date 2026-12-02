import { randomUUID } from "node:crypto";

// Customer voice notes for errands. Audio is stored in the database (like
// package photos), never as a device path, and is only served to the
// customer who recorded it, the rider assigned to that errand, and admins.

const allowedMimes = new Set(["audio/mp4", "audio/aac", "audio/m4a", "audio/x-m4a"]);
const unattachedLifetimeMs = 24 * 60 * 60 * 1000;

export function errandVoiceLimits() {
  const bytes = Number(process.env.ERRAND_VOICE_MAX_BYTES);
  const seconds = Number(process.env.ERRAND_VOICE_MAX_SECONDS);
  return {
    maxBytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 1_000_000,
    maxSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 120,
  };
}

function voiceError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

// AAC in an MP4/M4A container starts with an "ftyp" box; raw AAC (ADTS)
// starts with the 0xFFF sync word.
function looksLikeAac(bytes) {
  return (
    (bytes.length > 12 && bytes.subarray(4, 8).toString("latin1") === "ftyp") ||
    (bytes.length > 2 && bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0)
  );
}

export function createErrandVoiceNotes(database, readOrders) {
  const orderFor = (row) =>
    row?.order_id
      ? readOrders().find((order) => order.id === row.order_id && order.type === "errand")
      : null;

  function upload(user, body) {
    if (!user || user.role === "admin" || user.mode === "partner")
      throw voiceError("Switch to a customer account to record an errand", 403);
    const { maxBytes, maxSeconds } = errandVoiceLimits();
    const match =
      typeof body.data === "string"
        ? /^data:([a-z0-9/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(body.data)
        : null;
    if (!match || !allowedMimes.has(match[1]))
      throw voiceError("Upload an AAC (M4A) voice note");
    const bytes = Buffer.from(match[2], "base64");
    if (!bytes.length || bytes.length > maxBytes)
      throw voiceError(`Voice notes must be under ${Math.floor(maxBytes / 1000)} KB`);
    if (!looksLikeAac(bytes)) throw voiceError("The voice note is not valid AAC audio");
    const durationMs = Number(body.durationMs);
    if (
      !Number.isFinite(durationMs) ||
      durationMs < 500 ||
      durationMs > maxSeconds * 1000
    )
      throw voiceError(`Voice notes must be between 1 and ${maxSeconds} seconds`);
    database
      .prepare("DELETE FROM errand_voice_notes WHERE order_id IS NULL AND created_at < ?")
      .run(new Date(Date.now() - unattachedLifetimeMs).toISOString());
    const pending = database
      .prepare(
        "SELECT COUNT(*) AS count FROM errand_voice_notes WHERE owner_id=? AND order_id IS NULL",
      )
      .get(user.id).count;
    if (pending >= 5)
      throw voiceError("Too many unsent voice notes. Delete one and try again.", 429);
    const id = randomUUID();
    database
      .prepare("INSERT INTO errand_voice_notes VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        id,
        user.id,
        null,
        "audio/mp4",
        bytes,
        Math.round(durationMs),
        new Date().toISOString(),
      );
    return { id, durationMs: Math.round(durationMs) };
  }

  // A voice note may be attached once, by its owner, to one errand.
  function assertClaimable(user, id, orderId = null) {
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id))
      throw voiceError("Invalid voice note reference");
    const row = database.prepare("SELECT * FROM errand_voice_notes WHERE id=?").get(id);
    if (!row || row.owner_id !== user.id)
      throw voiceError("Voice note not found. Record it again.", 404);
    // A link to an order that was never saved (failed write) does not block
    // a retry; a link to a real, different errand does.
    if (row.order_id && row.order_id !== orderId && orderFor(row))
      throw voiceError("This voice note belongs to another errand", 409);
    return row.duration_ms;
  }

  function attach(id, orderId) {
    database
      .prepare("UPDATE errand_voice_notes SET order_id=? WHERE id=?")
      .run(orderId, id);
  }

  function remove(user, body) {
    const row = database
      .prepare("SELECT * FROM errand_voice_notes WHERE id=?")
      .get(String(body.id || ""));
    if (!row || row.owner_id !== user.id) throw voiceError("Voice note not found", 404);
    if (row.order_id)
      throw voiceError("A voice note on a booked errand cannot be deleted", 409);
    database.prepare("DELETE FROM errand_voice_notes WHERE id=?").run(row.id);
    return { deleted: true };
  }

  function read(user, id) {
    const row = database.prepare("SELECT * FROM errand_voice_notes WHERE id=?").get(id);
    if (!row || !user) return null;
    const order = orderFor(row);
    const allowed =
      user.role === "admin" ||
      row.owner_id === user.id ||
      (user.role === "partner" &&
        order &&
        order.driverId &&
        order.driverId === user.driverId &&
        !["cancelled"].includes(order.status));
    return allowed ? { mime: row.mime, content: row.content } : null;
  }

  return { upload, assertClaimable, attach, remove, read };
}
