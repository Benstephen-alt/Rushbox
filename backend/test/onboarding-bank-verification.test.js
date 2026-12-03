import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { financialFixture, pricingFixture } from "./support/financial-fixture.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { FinancialOperations } from "../src/financial-operations.js";
import { FinancialBankAccounts } from "../src/financial-bank-accounts.js";
import { PartnerEngine } from "../src/partners.js";
import { initialState } from "../src/domain.js";
const user = {
  id: "bank-applicant",
  role: "customer",
  name: "Fixture Legal Name",
  phone: "08010000001",
};
const fields = {
  fullName: user.name,
  dateOfBirth: "1990-01-01",
  address: "Fixture address",
  emergencyName: "Emergency contact",
  emergencyPhone: "08011112222",
  identityType: "Identity card",
  identityNumber: "FIXTURE-123",
  licenceNumber: "LICENSE-123",
  licenceExpiry: "2030-12-31",
  vehicleType: "CAR",
  vehicleMake: "Test",
  vehicleModel: "Car",
  registration: "TEST123",
  vehicleOwnership: "PARTNER_OWNED",
  bankCode: "001",
  bankName: "Untrusted bank label",
  bankAccountName: "User typed name",
  bankAccountNumber: "0123456789",
  consent: true,
};
function setup(t) {
  const { ledger, store } = financialFixture(t);
  ledger.environment = "test";
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Isolated onboarding bank verification test",
  });
  const finance = new FinancialOperations(ledger, pricing);
  const state = initialState();
  const partners = (finance.partners = new PartnerEngine(
    store,
    [user],
    () => state,
    randomBytes(32),
  ));
  partners.finance = finance;
  let wrong = false;
  finance.payments = {
    provider: {
      call: async (path) => {
        if (path.startsWith("/bank?")) return [{ code: "001", name: "Provider Bank" }];
        assert.match(path, /account_number=0123456789&bank_code=001/);
        return {
          account_number: wrong ? "9999999999" : "0123456789",
          account_name: user.name,
        };
      },
    },
  };
  const banks = (finance.bankAccounts = new FinancialBankAccounts(finance));
  const id = partners.handle(user, "draft", { service: "TAXI_DRIVER", fields }).id;
  const verify = () =>
    banks.verifyApplication(user, {
      id,
      bankCode: "001",
      accountNumber: fields.bankAccountNumber,
      ownershipConfirmed: true,
    });
  return {
    ledger,
    store,
    finance,
    partners,
    banks,
    id,
    verify,
    wrong: () => (wrong = true),
  };
}
test("application bank resolution is owner-scoped, provider-authoritative and invalidates on edits", async (t) => {
  const f = setup(t);
  assert.throws(
    () => f.partners.handle(user, "submit", { id: f.id }),
    /Verify your bank/,
  );
  await assert.rejects(() =>
    f.banks.verifyApplication(
      { ...user, id: "stranger" },
      {
        id: f.id,
        bankCode: "001",
        accountNumber: fields.bankAccountNumber,
        ownershipConfirmed: true,
      },
    ),
  );
  const result = await f.verify();
  assert.equal(result.accountName, user.name);
  let app = f.partners.application(f.id, user);
  assert.ok(f.banks.validApplication(app));
  assert.equal(f.partners.open(app.secure).bankName, "Provider Bank");
  assert.ok(!JSON.stringify(app.bankVerification).includes(fields.bankAccountNumber));
  f.partners.handle(user, "draft", {
    service: "TAXI_DRIVER",
    fields: { bankAccountName: "Forged new name" },
  });
  app = f.partners.application(f.id, user);
  assert.equal(app.bankVerification, null);
  assert.throws(
    () => f.partners.handle(user, "submit", { id: f.id }),
    /Verify your bank/,
  );
  f.wrong();
  await assert.rejects(f.verify, /could not verify/);
});
test("verified application bank is linked only after admin approval, without replacing an existing payout destination", async (t) => {
  const f = setup(t);
  await f.verify();
  assert.deepEqual(f.banks.list(user.id), []);
  const image =
    "data:image/png;base64," +
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 0, 0, 0, 0]).toString(
      "base64",
    );
  for (const purpose of [
    "identity",
    "licence",
    "portrait",
    "vehicle_registration",
    "insurance",
    "roadworthiness",
  ])
    f.partners.handle(user, "upload", { applicationId: f.id, purpose, dataUrl: image });
  f.partners.handle(user, "submit", { id: f.id });
  f.partners.handle({ id: "admin", role: "admin" }, "review", {
    id: f.id,
    decision: "APPROVED",
    reason: "Reviewed legal identity, licence and bank details",
  });
  const bank = f.banks.list(user.id)[0];
  assert.equal(bank.status, "VERIFIED");
  assert.equal(bank.lastFour, "6789");
  assert.equal(bank.accountNumber, undefined);
  const app = f.partners.application(f.id, user);
  f.banks.activateApplication(app, f.partners.open(app.secure), user);
  assert.equal(f.banks.list(user.id).length, 1);
});
test("expired sessions cannot commit a bank verification after provider resolution", async (t) => {
  const f = setup(t);
  await assert.rejects(
    () =>
      f.banks.verifyApplication(
        user,
        {
          id: f.id,
          bankCode: "001",
          accountNumber: fields.bankAccountNumber,
          ownershipConfirmed: true,
        },
        () => false,
      ),
    /Session expired/,
  );
  assert.equal(f.partners.application(f.id, user).bankVerification, undefined);
});
