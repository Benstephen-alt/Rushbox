import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RideStore } from "../src/ride-store.js";
import { PartnerEngine } from "../src/partners.js";
import { initialState } from "../src/domain.js";
import { createAuthentication, createDemoAccounts } from "../src/auth.js";
import { partnerEarning, payoutAvailable } from "../src/partner-finance.js";

const customer = {
  id: "customer-1",
  name: "Fixture customer",
  phone: "08010000001",
  role: "customer",
};
const admin = { id: "admin-1", role: "admin" };
const stranger = { id: "stranger", role: "customer" };
const fields = {
  fullName: "Fixture Legal Name",
  dateOfBirth: "1990-01-01",
  address: "Fixture residential address",
  emergencyName: "Fixture Contact",
  emergencyPhone: "08011112222",
  identityType: "Identity card",
  identityNumber: "FIXTURE-ID-123",
  licenceNumber: "FIXTURE-LICENCE",
  licenceExpiry: "2030-12-31",
  vehicleType: "CAR",
  vehicleMake: "Fixture Make",
  vehicleModel: "Fixture Model",
  registration: "TEST-123",
  vehicleOwnership: "PARTNER_OWNED",
  bankName: "Fixture Bank",
  bankAccountName: "Fixture Legal Name",
  bankAccountNumber: "0123456789",
  consent: true,
};
const image =
  "data:image/png;base64," +
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 0, 0, 0, 0]).toString(
    "base64",
  );

function setup(t) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const state = initialState();
  const accounts = createDemoAccounts("Fixture-password!2026");
  const engine = new PartnerEngine(store, accounts, () => state, randomBytes(32));
  engine.migrateLegacy();
  engine.project(state);
  return { store, state, accounts, engine };
}

function submit(engine, service = "TAXI_DRIVER", extra = {}) {
  const draft = engine.handle(customer, "draft", {
    service,
    fields: { ...fields, vehicleType: service === "TAXI_DRIVER" ? "CAR" : "MOTORCYCLE" },
    ...extra,
  });
  const application = engine
    .view(customer)
    .applications.find((application) => application.id === draft.id);
  for (const purpose of application.category === "COMPANY_FLEET"
    ? ["identity", "licence", "portrait"]
    : [
        "identity",
        "licence",
        "portrait",
        "vehicle_registration",
        "insurance",
        "roadworthiness",
      ])
    engine.handle(customer, "upload", {
      applicationId: draft.id,
      purpose,
      dataUrl: image,
    });
  engine.handle(customer, "submit", { id: draft.id });
  return draft.id;
}

test("drafts resume privately, encrypt sensitive details and cannot grant roles", (t) => {
  const { engine, store, accounts } = setup(t);
  const draft = engine.handle(customer, "draft", {
    service: "TAXI_DRIVER",
    fields: {
      fullName: fields.fullName,
      bankAccountNumber: fields.bankAccountNumber,
      role: "ADMIN",
    },
  });
  assert.equal(engine.view(customer).applications[0].fields.fullName, fields.fullName);
  assert.equal(engine.view(stranger).applications.length, 0);
  assert.equal(engine.resolveUser(customer, "partner").role, "customer");
  assert.equal(engine.view(customer).applications[0].fields.role, undefined);
  const raw = store.database
    .prepare("SELECT document FROM partner_applications WHERE id=?")
    .get(draft.id).document;
  assert(!raw.includes(fields.fullName));
  assert(!raw.includes(fields.bankAccountNumber));
  assert.equal(accounts.filter((account) => account.id === customer.id).length, 1);
  assert.throws(() => engine.handle(customer, "submit", { id: draft.id }), /required/);
  engine.handle(customer, "draft", {
    service: "TAXI_DRIVER",
    fields: { address: "Resumed address" },
  });
  assert.equal(engine.view(customer).applications.length, 1);
  assert.equal(engine.view(customer).applications[0].fields.address, "Resumed address");
  engine.handle(customer, "draft", {
    service: "TAXI_DRIVER",
    fields: { dateOfBirth: "1995-05-12" },
  });
  engine.handle(customer, "draft", {
    service: "TAXI_DRIVER",
    fields: { identityType: "Test identity" },
  });
  const resumed = engine.view(customer).applications[0].fields;
  assert.equal(resumed.dateOfBirth, "1995-05-12");
  assert.equal(resumed.identityType, "Test identity");
  assert.equal(resumed.address, "Resumed address");
  assert.equal(resumed.bankAccountNumber, fields.bankAccountNumber);
});

test("required verification, document ownership and submitted application locking are enforced", (t) => {
  const { engine, store } = setup(t);
  const draft = engine.handle(customer, "draft", { service: "TAXI_DRIVER", fields });
  assert.throws(() => engine.handle(customer, "submit", { id: draft.id }), /Upload all/);
  assert.throws(
    () =>
      engine.handle(stranger, "upload", {
        applicationId: draft.id,
        purpose: "identity",
        dataUrl: image,
      }),
    /not found/,
  );
  const photo = engine.handle(customer, "upload", {
    applicationId: draft.id,
    purpose: "identity",
    dataUrl: image,
  });
  assert.equal(engine.document(stranger, photo.id), null);
  assert(engine.document(admin, photo.id).bytes.length > 0);
  assert(
    !Buffer.from(
      store.database
        .prepare("SELECT content FROM partner_documents WHERE id=?")
        .get(photo.id).content,
    ).includes(Buffer.from([137, 80, 78, 71])),
  );
  const id = submit(engine);
  assert.throws(
    () =>
      engine.handle(customer, "draft", {
        service: "TAXI_DRIVER",
        fields: { fullName: "Changed" },
      }),
    /awaiting admin/,
  );
  assert.throws(
    () =>
      engine.handle(customer, "upload", {
        applicationId: id,
        purpose: "licence",
        dataUrl: image,
      }),
    /editable/,
  );
  assert.throws(
    () =>
      engine.handle(customer, "review", {
        id,
        decision: "APPROVED",
        reason: "Self approve",
      }),
    /Admin/,
  );
});

test("approval adds roles to one identity and supports two services with suitable vehicles", (t) => {
  const { engine, accounts, state } = setup(t);
  const first = submit(engine);
  engine.handle(admin, "review", {
    id: first,
    decision: "APPROVED",
    reason: "Fixture documents checked",
  });
  const driver = engine.resolveUser(customer, "partner");
  assert.equal(driver.id, customer.id);
  assert(driver.roles.includes("CUSTOMER"));
  assert(driver.roles.includes("TAXI_DRIVER"));
  assert.equal(accounts.length, 3);
  const second = submit(engine, "DELIVERY_RIDER");
  engine.handle(admin, "review", {
    id: second,
    decision: "APPROVED",
    reason: "Fixture rider documents checked",
  });
  assert(engine.resolveUser(customer).roles.includes("DELIVERY_RIDER"));
  engine.project(state);
  assert.equal(state.drivers.find((item) => item.id === driver.driverId).role, "taxi");
  engine.handle(driver, "service", { service: "DELIVERY_RIDER" });
  engine.project(state);
  assert.equal(
    state.drivers.find((item) => item.id === driver.driverId).role,
    "delivery",
  );
  assert.equal(engine.membership(customer.id).vehicle.type, "MOTORCYCLE");
});

test("session role switching checks live membership without granting admin or duplicate accounts", (t) => {
  const { engine, accounts } = setup(t);
  const auth = createAuthentication(
    accounts,
    Date.now,
    async () => {},
    (user, mode) => engine.resolveUser(user, mode),
  );
  const login = auth.login(customer.phone, "Fixture-password!2026", "fixture-ip");
  assert.throws(() => auth.switchMode(login.token, "partner"), /approved role/);
  const id = submit(engine);
  engine.handle(admin, "review", { id, decision: "APPROVED", reason: "Checked" });
  assert.equal(auth.switchMode(login.token, "partner").id, customer.id);
  assert.equal(auth.userForToken(login.token).role, "partner");
  assert.throws(() => auth.switchMode(login.token, "admin"), /approved role/);
  assert.equal(auth.switchMode(login.token, "customer").role, "customer");
});

test("company invitations need matching identity and admin approval with an available fleet vehicle", (t) => {
  const { engine } = setup(t);
  const invitation = engine.handle(admin, "invite", {
    phone: customer.phone,
    services: ["TAXI_DRIVER"],
    companyId: "Fixture Fleet",
  });
  assert.throws(
    () =>
      engine.handle(stranger, "draft", {
        service: "TAXI_DRIVER",
        invitationId: invitation.id,
      }),
    /unavailable/,
  );
  const id = submit(engine, "TAXI_DRIVER", { invitationId: invitation.id });
  assert.throws(
    () => engine.handle(admin, "review", { id, decision: "APPROVED", reason: "Checked" }),
    /vehicle/,
  );
  const vehicle = engine.handle(admin, "vehicle", {
    companyId: "Fixture Fleet",
    registration: "COMPANY-1",
    label: "Company car",
    type: "CAR",
  });
  engine.handle(admin, "review", {
    id,
    decision: "APPROVED",
    reason: "Checked identity and fleet vehicle",
    vehicleId: vehicle.id,
  });
  const member = engine.membership(customer.id);
  assert.equal(member.category, "COMPANY_FLEET");
  assert.equal(member.commissionRate, 0);
  assert.equal(member.compensation.type, "FIXED_PERIOD");
  assert.equal(member.vehicleId, vehicle.id);
  assert.equal(partnerEarning(member, 5000, 0.15), 0);
});

test("operational suspension and active jobs prevent conflicting partner changes", (t) => {
  const { engine, state } = setup(t);
  const id = submit(engine);
  engine.handle(admin, "review", { id, decision: "APPROVED", reason: "Checked" });
  const member = engine.membership(customer.id);
  const update = {
    userId: member.userId,
    status: "SUSPENDED",
    payoutPolicy: "MANUAL",
    commissionRate: 0.2,
    compensationType: "REVENUE_SHARE",
    compensationAmount: 0,
    compensationShare: 0.8,
    reason: "Fixture suspension",
  };
  state.orders.push({ driverId: member.driverId, status: "accepted" });
  assert.throws(() => engine.handle(admin, "member", update), /active jobs/);
  assert.throws(
    () =>
      engine.handle(engine.resolveUser(customer, "partner"), "service", {
        service: "TAXI_DRIVER",
      }),
    /active jobs/,
  );
  state.orders = [];
  engine.handle(admin, "member", update);
  engine.project(state);
  assert.equal(
    state.drivers.find((driver) => driver.id === member.driverId).approved,
    false,
  );
  assert.equal(
    state.drivers.find((driver) => driver.id === member.driverId).online,
    false,
  );
});

test("payouts use accrued immutable ledger entries and are idempotent", (t) => {
  const { engine, store } = setup(t);
  const id = submit(engine);
  engine.handle(admin, "review", { id, decision: "APPROVED", reason: "Checked" });
  const member = engine.membership(customer.id);
  const payload = {
    userId: member.userId,
    amount: 1000,
    reference: "fixture-bank-transfer",
  };
  assert.throws(() => engine.handle(customer, "payout", payload), /Admin/);
  assert.throws(() => engine.handle(admin, "payout", payload), /exceeds/);
  store.transaction((state) =>
    state.ledger.push({
      id: "fixture-earning",
      operationKey: "fixture-earning",
      kind: "driver_earning",
      driverId: member.driverId,
      amount: 1500,
      createdAt: new Date().toISOString(),
    }),
  );
  engine.handle(admin, "payout", payload);
  engine.handle(admin, "payout", payload);
  assert.equal(engine.view(customer).payoutAvailable, 500);
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "partner_payout").length,
    1,
  );
  assert.throws(
    () => store.database.exec("UPDATE ride_ledger SET document='{}'"),
    /immutable/,
  );
  assert.throws(() => store.database.exec("DELETE FROM partner_audit"), /immutable/);
});

test("profile addresses and support requests stay scoped and keep verification honest", (t) => {
  const { engine } = setup(t);
  engine.handle(customer, "profile", {
    name: "New fixture name",
    email: "fixture@example.test",
    addresses: [{ label: "Home", address: "Fixture home address" }],
    ticket: "Fixture support issue",
  });
  const result = engine.view(customer);
  assert.equal(result.profile.addresses.length, 1);
  assert.equal(engine.view(stranger).profile.addresses.length, 0);
  assert.equal(engine.resolveUser(customer).name, "New fixture name");
  assert.equal(engine.resolveUser(customer).phoneVerified, undefined);
  const ticket = result.profile.tickets[0];
  engine.handle(admin, "support", {
    id: ticket.id,
    userId: customer.id,
    response: "Fixture response",
  });
  assert.equal(engine.view(customer).profile.tickets[0].status, "RESOLVED");
});

test("independent cash retained is not paid again and fixed company compensation follows policy", (t) => {
  assert.equal(
    payoutAvailable(
      [
        { kind: "driver_earning", driverId: "d1", rideId: "r1", amount: 850 },
        { kind: "commission_receivable", driverId: "d1", rideId: "r1", amount: 150 },
      ],
      "d1",
    ),
    0,
  );
  const { engine, store } = setup(t);
  const invite = engine.handle(admin, "invite", {
    phone: customer.phone,
    services: ["TAXI_DRIVER"],
    companyId: "Payroll Fleet",
  });
  const id = submit(engine, "TAXI_DRIVER", { invitationId: invite.id });
  const vehicle = engine.handle(admin, "vehicle", {
    companyId: "Payroll Fleet",
    registration: "PAYROLL-1",
    label: "Payroll car",
    type: "CAR",
  });
  engine.handle(admin, "review", {
    id,
    decision: "APPROVED",
    reason: "Verified fixture",
    vehicleId: vehicle.id,
  });
  engine.handle(admin, "member", {
    userId: customer.id,
    status: "ACTIVE",
    payoutPolicy: "MONTHLY",
    commissionRate: 0,
    compensationType: "FIXED_PERIOD",
    compensationAmount: 10000,
    compensationShare: 0,
    reason: "Fixture monthly policy",
  });
  assert.throws(
    () =>
      engine.handle(admin, "compensation", {
        userId: customer.id,
        amount: 12000,
        reference: "2026-10",
      }),
    /configured/,
  );
  engine.handle(admin, "compensation", {
    userId: customer.id,
    amount: 10000,
    reference: "2026-10",
  });
  engine.handle(admin, "payout", {
    userId: customer.id,
    amount: 5000,
    reference: "BANK-1",
  });
  assert.equal(engine.view(customer).payoutAvailable, 5000);
  assert.throws(
    () =>
      engine.handle(admin, "payout", {
        userId: customer.id,
        amount: 4000,
        reference: "BANK-1",
      }),
    /different amount/,
  );
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "partner_payout").length,
    1,
  );
});
