import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RideStore } from "../src/ride-store.js";
import { PartnerEngine } from "../src/partners.js";
import { createAuthentication, createDemoAccounts } from "../src/auth.js";
import { AdminSecurity, adminRoles } from "../src/admin-security.js";
import { SupportCommunications } from "../src/support-communications.js";

function fixture() {
  const store = new RideStore(":memory:");
  const accounts = createDemoAccounts("Support-test!2026");
  const partners = new PartnerEngine(
    store,
    accounts,
    () => ({ drivers: [], orders: [] }),
    randomBytes(32),
  );
  partners.handle({ id: "customer-1", role: "customer" }, "profile", {
    ticket: "Fixture service support request",
  });
  const ticket = partners.profile("customer-1").tickets[0];
  const security = new AdminSecurity(
    store,
    accounts,
    createAuthentication(accounts),
    partners,
  );
  const support = new SupportCommunications({
    db: store.database,
    security,
    customerIo: () => undefined,
    adminIo: () => undefined,
    notify: () => {},
  });
  const customer = { kind: "user", userId: "customer-1", name: "Fixture customer" };
  const admin = {
    kind: "staff",
    userId: "admin-1",
    name: "Fixture support",
    role: "SUPER_ADMIN",
    permissions: adminRoles.SUPER_ADMIN,
  };
  return {
    store,
    partners,
    ticket,
    security,
    support,
    customer,
    admin,
    assign: () =>
      store.database
        .prepare(
          "INSERT INTO admin_records VALUES ('support-metadata', ?, ?) ON CONFLICT(collection,id) DO UPDATE SET document=excluded.document",
        )
        .run(ticket.id, JSON.stringify({ id: ticket.id, assignee: "admin-1" })),
  };
}
test("support chat is owner-scoped, assigned-staff-only, immutable and retry-safe", () => {
  const { store, ticket, support, customer, admin, assign } = fixture();
  try {
    assert.throws(
      () => support.thread({ ...customer, userId: "other-customer" }, ticket.id),
      /not found/,
    );
    assert.throws(
      () =>
        support.message(admin, {
          ticketId: ticket.id,
          body: "Fixture reply",
          requestId: "support-one",
        }),
      /assigned/,
    );
    assign();
    const customerMessage = support.message(customer, {
      ticketId: ticket.id,
      body: "Fixture follow up",
      requestId: "customer-one",
    });
    assert.equal(
      support.message(customer, {
        ticketId: ticket.id,
        body: "Fixture follow up",
        requestId: "customer-one",
      }).id,
      customerMessage.id,
    );
    assert.throws(
      () =>
        support.message(customer, {
          ticketId: ticket.id,
          body: "Different text",
          requestId: "customer-one",
        }),
      /Retry key/,
    );
    support.message(admin, {
      ticketId: ticket.id,
      body: "Fixture support reply",
      requestId: "staff-reply",
    });
    assert.equal(support.thread(customer, ticket.id).messages.length, 2);
    assert.equal(support.thread(customer, ticket.id).ticket.assignee, undefined);
    assert.throws(
      () =>
        support.thread(
          {
            ...admin,
            userId: "other-staff",
            role: "SUPPORT_ADMIN",
            permissions: adminRoles.SUPPORT_ADMIN,
          },
          ticket.id,
        ),
      /assigned/,
    );
    assert.throws(
      () => store.database.prepare("DELETE FROM support_messages").run(),
      /immutable/,
    );
  } finally {
    store.close();
  }
});
test("support voice tokens are microphone-only, ticket-scoped and revoked when assignments close", async () => {
  const keys = ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"];
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    LIVEKIT_URL: "wss://voice.fixture.invalid",
    LIVEKIT_API_KEY: "fixture-key",
    LIVEKIT_API_SECRET: "fixture-secret-at-least-32-characters",
  });
  const { store, partners, ticket, security, support, customer, admin, assign } =
    fixture();
  try {
    await assert.rejects(
      support.callToken(customer, { ticketId: ticket.id }),
      /assigned first/,
    );
    assign();
    const result = await support.callToken(admin, { ticketId: ticket.id });
    const grant = JSON.parse(
      Buffer.from(result.token.split(".")[1], "base64url").toString(),
    );
    assert.equal(grant.sub, "admin-1");
    assert.equal(grant.video.room, `support-${ticket.id}-admin-1`);
    assert.deepEqual(grant.video.canPublishSources, ["microphone"]);
    assert(grant.exp - grant.nbf <= 300);
    await assert.rejects(
      support.callToken(
        { ...customer, userId: "other-customer" },
        { ticketId: ticket.id },
      ),
      /not found/,
    );
    await assert.rejects(
      support.callToken({ ...admin, sessionValid: () => false }, { ticketId: ticket.id }),
      /expired/,
    );
    const removed = [];
    support.service = { deleteRoom: async (room) => removed.push(room) };
    partners.handle({ id: "admin-1", role: "admin" }, "support", {
      id: ticket.id,
      userId: "customer-1",
      response: "Fixture issue resolved",
    });
    support.cleanup();
    assert.deepEqual(removed, [`support-${ticket.id}-admin-1`]);
    await assert.rejects(support.callToken(admin, { ticketId: ticket.id }), /closed/);
  } finally {
    store.close();
    for (const key of keys)
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
  }
});
