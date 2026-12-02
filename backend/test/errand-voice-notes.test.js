import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createErrandVoiceNotes } from "../src/errand-voice-notes.js";

function setup() {
  const database = new DatabaseSync(":memory:");
  database.exec(
    readFileSync(
      new URL("../migrations/014_errand_voice_notes.sql", import.meta.url),
      "utf8",
    ),
  );
  const orders = [];
  return { database, orders, notes: createErrandVoiceNotes(database, () => orders) };
}

// Minimal M4A header: size + "ftyp" + brand, then padding.
const m4a = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from("ftypM4A ", "latin1"),
  Buffer.alloc(64, 1),
]);
const upload = (data = m4a, durationMs = 4000, mime = "audio/mp4") => ({
  data: `data:${mime};base64,${data.toString("base64")}`,
  durationMs,
});
const customer = { id: "customer-1", role: "customer", mode: "customer" };
const stranger = { id: "customer-2", role: "customer", mode: "customer" };
const rider = { id: "rider-user", role: "partner", mode: "partner", driverId: "d1" };
const otherRider = { id: "rider-2", role: "partner", mode: "partner", driverId: "d2" };

test("valid AAC uploads are stored; bad audio and lengths are rejected", () => {
  const { notes } = setup();
  const saved = notes.upload(customer, upload());
  assert.match(saved.id, /^[0-9a-f-]{36}$/);
  assert.equal(saved.durationMs, 4000);
  assert.throws(() => notes.upload(customer, upload(m4a, 4000, "audio/wav")), /AAC/);
  assert.throws(
    () => notes.upload(customer, upload(Buffer.from("not audio at all"))),
    /not valid AAC/,
  );
  assert.throws(() => notes.upload(customer, upload(m4a, 200)), /between 1 and/);
  assert.throws(() => notes.upload(customer, upload(m4a, 10 * 60 * 1000)), /between/);
  assert.throws(() => notes.upload(rider, upload()), /customer account/);
});

test("only the owner can attach a note, once, to one errand", () => {
  const { notes, orders } = setup();
  const { id } = notes.upload(customer, upload());
  assert.throws(() => notes.assertClaimable(stranger, id), /not found/);
  notes.assertClaimable(customer, id);
  orders.push({ id: "order-1", type: "errand", status: "placed", driverId: null });
  notes.attach(id, "order-1");
  // Idempotent retry for the same errand is allowed; another errand is not.
  notes.assertClaimable(customer, id, "order-1");
  assert.throws(() => notes.assertClaimable(customer, id, "order-2"), /another errand/);
  // A booked note cannot be deleted.
  assert.throws(() => notes.remove(customer, { id }), /booked errand/);
});

test("a link to an order that was never saved does not block a retry", () => {
  const { notes } = setup();
  const { id } = notes.upload(customer, upload());
  notes.attach(id, "lost-order");
  notes.assertClaimable(customer, id, "new-order");
});

test("playback is limited to the owner, the assigned rider and admins", () => {
  const { notes, orders } = setup();
  const { id } = notes.upload(customer, upload());
  orders.push({ id: "order-1", type: "errand", status: "accepted", driverId: "d1" });
  notes.attach(id, "order-1");
  assert.ok(notes.read(customer, id));
  assert.ok(notes.read(rider, id));
  assert.ok(notes.read({ id: "admin", role: "admin" }, id));
  assert.equal(notes.read(otherRider, id), null);
  assert.equal(notes.read(stranger, id), null);
  orders[0].status = "cancelled";
  assert.equal(notes.read(rider, id), null);
});

test("unsent notes can be deleted by their owner only", () => {
  const { notes } = setup();
  const { id } = notes.upload(customer, upload());
  assert.throws(() => notes.remove(stranger, { id }), /not found/);
  assert.deepEqual(notes.remove(customer, { id }), { deleted: true });
  assert.equal(notes.read(customer, id), null);
});
