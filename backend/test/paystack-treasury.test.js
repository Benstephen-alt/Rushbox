import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { FinancialLedger } from "../src/financial-ledger.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { FinancialOperations } from "../src/financial-operations.js";
import { PaystackTreasury } from "../src/paystack-treasury.js";
import { pricingFixture } from "./support/financial-fixture.js";
import { FinancialRuntime } from "../src/financial-runtime.js";
import { FinancialBankAccounts } from "../src/financial-bank-accounts.js";

function setup(t) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const ledger = new FinancialLedger(store, { environment: "test" });
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Publish isolated treasury test prices",
  });
  const finance = new FinancialOperations(ledger, pricing);
  finance.requireActive = () => {};
  finance.partners = { open: JSON.parse, seal: JSON.stringify };
  finance.accounts = [{ id: "admin" }];
  let balance = 30000,
    sends = 0;
  finance.payments = {
    provider: {
      call: async (path) => {
        if (path === "/balance") return [{ currency: "NGN", balance }];
        if (path.startsWith("/transfer?"))
          return [
            {
              id: 1,
              reference: "external-transfer",
              amount: 20000,
              currency: "NGN",
              domain: "test",
              status: "success",
              recipient: { account_number: "DO NOT STORE" },
            },
          ];
        if (path.startsWith("/settlement?"))
          return [
            {
              id: 2,
              effective_amount: 10000,
              total_fees: 200,
              currency: "NGN",
              domain: "test",
              status: "success",
            },
          ];
        if (path.startsWith("/balance/ledger?")) return [];
        throw Error(path);
      },
    },
  };
  finance.transfers = {
    enabled: true,
    requireEnabled: () => {},
    send: async (actor, id) => {
      sends++;
      return finance.save("withdrawals", {
        ...finance.get("withdrawals", id),
        status: "PROCESSING",
        transferReference: "reference-" + id,
      });
    },
  };
  const treasury = (finance.treasury = new PaystackTreasury(finance));
  treasury.configure("admin", {
    ...treasury.policy(),
    emergencyPaused: false,
    providerFeeReserveKobo: 1000,
    reason: "Enable isolated test withdrawal policy",
  });
  function request(id, kind = "DRIVER_AVAILABLE", automaticPartnerRequest = false) {
    const bank = {
      id: "bank-" + id,
      ownerId: id,
      status: "VERIFIED",
      version: 1,
      createdAt: 1,
    };
    finance.save("banks", bank);
    ledger.post(
      "earnings-" + id,
      [
        { kind: "BANK_CLEARING", debitKobo: 100000 },
        { kind, owner: id, creditKobo: 100000 },
      ],
      {},
    );
    return finance.reserveWithdrawal(
      id,
      kind,
      { requestId: "request-" + id.padEnd(20, "0"), amountKobo: 20000 },
      bank,
      { automaticPartnerRequest },
    );
  }
  return {
    finance,
    ledger,
    treasury,
    request,
    balance: (value) => (balance = value),
    sends: () => sends,
  };
}

test("PT defaults pause withdrawals and require a configured provider fee reserve", (t) => {
  const s = setup(t),
    row = s.request("driver");
  s.treasury.configure("admin", {
    ...s.treasury.policy(),
    emergencyPaused: true,
    reason: "Pause all isolated test withdrawals",
  });
  assert.throws(() => s.request("other"), /paused/);
  s.treasury.configure("admin", {
    ...s.treasury.policy(),
    emergencyPaused: false,
    providerFeeReserveKobo: null,
    reason: "Require explicit provider fee reserve",
  });
  return assert.rejects(() => s.treasury.reserveProviderFunds(row), /fee reserve/);
});

test("concurrent transfers cannot overcommit provider balance; awaiting funds retain earnings reservation", async (t) => {
  const s = setup(t),
    first = s.request("driver-one"),
    second = s.request("driver-two");
  for (const row of [first, second])
    s.finance.reviewWithdrawal("admin", row.id, {
      status: "APPROVED",
      reason: "Authorize isolated payout request",
    });
  const rows = await Promise.all(
    [first, second].map((row) =>
      s.treasury.send("admin", row.id, "Execute approved payout request"),
    ),
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    ["PROCESSING", "AWAITING_FUNDS"],
  );
  assert.equal(s.sends(), 1);
  assert.equal(
    s.ledger.balance("WITHDRAWAL_RESERVED", second.id),
    second.amountKobo + second.feeKobo,
  );
  s.balance(100000);
  assert.equal(
    (await s.treasury.send("admin", second.id, "Resume authorized funded payout")).status,
    "PROCESSING",
  );
  assert.equal(s.sends(), 2);
});

test("manual and hybrid approval retain requests; automatic uses eligible requests only", async (t) => {
  const s = setup(t),
    row = s.request("automatic-driver");
  await s.treasury.process(row.id);
  assert.equal(s.sends(), 0);
  s.treasury.configure("admin", {
    ...s.treasury.policy(),
    mode: "HYBRID",
    automaticThresholdKobo: 10000,
    reason: "Configure hybrid test approval threshold",
  });
  await s.treasury.process(row.id);
  assert.equal(s.sends(), 0);
  s.treasury.configure("admin", {
    ...s.treasury.policy(),
    mode: "AUTOMATIC",
    reason: "Enable automatic isolated test approval",
  });
  await s.treasury.process(row.id);
  assert.equal(s.sends(), 1);
});

test("new driver and rider self-service requests process automatically without changing older or restaurant approvals", async (t) => {
  for (const kind of ["DRIVER_AVAILABLE", "RIDER_AVAILABLE"]) {
    const s = setup(t);
    const old = s.request("old");
    await s.treasury.process(old.id);
    assert.equal(s.sends(), 0);
    const next = s.request("new", kind, true);
    await Promise.all([s.treasury.process(next.id), s.treasury.process(next.id)]);
    assert.equal(s.sends(), 1);
    assert.equal(s.finance.get("withdrawals", next.id).status, "PROCESSING");
    const restaurant = s.request("restaurant", "RESTAURANT_AVAILABLE", true);
    assert.equal(restaurant.automaticPartnerRequest, false);
    await s.treasury.process(restaurant.id);
    assert.equal(s.sends(), 1);
  }
});

test("bank changes hold withdrawals and live automation requires separate approval", async (t) => {
  const s = setup(t),
    row = s.request("held-driver");
  s.finance.save("banks", {
    id: "new-bank",
    ownerId: row.ownerId,
    createdAt: s.ledger.now(),
  });
  assert.throws(
    () => s.treasury.requireAvailable(s.finance.get("banks", row.bankId)),
    /bank account change/,
  );
  s.treasury.configure("admin", {
    ...s.treasury.policy(),
    mode: "AUTOMATIC",
    reason: "Test separate live automation activation",
  });
  s.ledger.environment = "live";
  await s.treasury.process(row.id);
  assert.equal(s.sends(), 0);
});

test("provider history stores only allowed fields and detects unmatched transfers", async (t) => {
  const s = setup(t);
  const snapshot = await s.treasury.synchronize({ page: 2 });
  assert.equal(snapshot.historyPage, 2);
  assert.equal(snapshot.transfers[0].recipient, undefined);
  assert.equal(snapshot.reconciliation.differences.length, 1);
  await assert.rejects(
    () => s.treasury.synchronize({ page: 0 }),
    /valid provider history page/,
  );
});

test("PT funding is idempotent business movement, never revenue or a provider balance increment", (t) => {
  const s = setup(t),
    body = {
      amountKobo: 50000,
      reference: "bank-funding-00001",
      evidenceReference: "verified-bank-statement",
      reason: "Record independently confirmed bank funding",
    };
  s.treasury.recordFunding("admin", body);
  s.treasury.recordFunding("admin", body);
  assert.equal(s.ledger.balance("PT_CLEARING"), 50000);
  assert.equal(s.ledger.balance("PLATFORM_REVENUE"), 0);
  assert.equal(s.treasury.snapshot().balance, null);
  assert.throws(() => s.treasury.recordFunding("admin", { ...body, amountKobo: 60000 }));
});

test("settlements require independent deposit evidence and expose differences without overwriting", async (t) => {
  const s = setup(t);
  await s.treasury.synchronize();
  const body = {
    id: "2",
    amountKobo: 9900,
    evidenceReference: "bank-statement-deposit-2",
    reason: "Independently verify settlement bank deposit",
  };
  s.treasury.confirmSettlement("admin", body);
  s.treasury.confirmSettlement("admin", body);
  assert.equal(s.finance.get("ptSettlementConfirmations", "2").differenceKobo, -100);
  assert.equal(s.treasury.snapshot().settlements[0].bankDepositConfirmed, true);
  assert.throws(
    () => s.treasury.confirmSettlement("admin", { ...body, amountKobo: 10000 }),
    /different bank evidence/,
  );
});

test("bulk settlement rejects duplicate references and non-restaurant withdrawals", async (t) => {
  const s = setup(t),
    row = s.request("restaurant", "RESTAURANT_AVAILABLE");
  await assert.rejects(
    () => s.treasury.bulk("admin", { ids: [row.id, row.id] }),
    /distinct/,
  );
  const driver = s.request("driver");
  await assert.rejects(
    () => s.treasury.bulk("admin", { ids: [driver.id] }),
    /restaurant settlement/,
  );
});

test("restaurant ledger ownership is scoped to authenticated owners, including users with another partner role", (t) => {
  const finance = {
    partners: { membership: () => ({ services: ["TAXI_DRIVER"], status: "ACTIVE" }) },
    getState: () => ({
      vendors: [{ id: "restaurant", ownerUserId: "owner", active: true }],
    }),
  };
  const member = (user, id) => FinancialRuntime.prototype.member.call(finance, user, id);
  assert.equal(member({ id: "owner" }, "restaurant").restaurantId, "restaurant");
  assert.equal(member({ id: "owner" }).services[0], "TAXI_DRIVER");
  assert.throws(
    () => member({ id: "other" }, "restaurant"),
    (error) => error.status === 403,
  );
});

test("bank changes require reauthentication, ownership confirmation and retire previous destinations", async (t) => {
  const s = setup(t),
    user = { id: "owner", name: "QA Partner" };
  let authenticated = 0;
  s.finance.member = () => ({ status: "ACTIVE" });
  s.finance.reauthenticate = () => {
    authenticated++;
  };
  s.finance.payments.provider.call = async (path) =>
    path.startsWith("/bank?")
      ? [{ code: "058", name: "Test bank" }]
      : { account_number: "0123456789", account_name: user.name };
  const banks = new FinancialBankAccounts(s.finance);
  await assert.rejects(
    () => banks.save(user, { accountNumber: "0123456789", bankCode: "058" }),
    /ownership/,
  );
  const first = await banks.save(user, {
    accountNumber: "0123456789",
    bankCode: "058",
    ownershipConfirmed: true,
  });
  const second = await banks.save(user, {
    accountNumber: "0123456789",
    bankCode: "058",
    ownershipConfirmed: true,
  });
  assert.equal(authenticated, 3);
  assert.equal(first.lastFour, "6789");
  assert.equal(first.accountNumber, undefined);
  assert.equal(s.finance.get("banks", first.id).status, "SUPERSEDED");
  assert.equal(second.version, 2);
  assert.throws(
    () => s.treasury.requireAvailable(s.finance.get("banks", second.id)),
    /bank account change/,
  );
});
