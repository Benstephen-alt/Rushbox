import { randomUUID } from "node:crypto";
import { kobo, basisPoints, financialError, canonical } from "./financial-ledger.js";

const integer = (value, name, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw financialError(`Invalid ${name}`);
  return value;
};
const boolean = (value, name) => {
  if (typeof value !== "boolean") throw financialError(`Set ${name} explicitly`);
  return value;
};
function chargeRule(rule) {
  if (!rule || !["fixed", "percentage"].includes(rule.type))
    throw financialError("Choose fixed or percentage service charge");
  const value = {
    enabled: boolean(rule.enabled, "service charge availability"),
    type: rule.type,
    fixedKobo: kobo(rule.fixedKobo),
    rateBps: integer(rule.rateBps, "service charge basis points", 0, 10000),
    minKobo: kobo(rule.minKobo),
    maxKobo: rule.maxKobo === null ? null : kobo(rule.maxKobo),
  };
  if (value.maxKobo !== null && value.maxKobo < value.minKobo)
    throw financialError("Maximum charge must cover minimum charge");
  return value;
}
function subscriptionRule(rule) {
  if (!rule) throw financialError("Configure subscription rules");
  return {
    amountKobo: kobo(rule.amountKobo),
    enabled: boolean(rule.enabled, "subscription billing"),
    enforcement: boolean(rule.enforcement, "subscription enforcement"),
    graceHours: integer(rule.graceHours, "subscription grace period", 0, 168),
    reminderHours: integer(rule.reminderHours, "subscription reminder window", 0, 168),
  };
}
export function validateFinancialPricing(input) {
  if (!input || input.currency !== "NGN")
    throw financialError("Configure NGN financial pricing");
  const food = input.food;
  const withdrawal = input.withdrawal;
  if (!food || !withdrawal || !input.cash)
    throw financialError("Complete all financial pricing sections");
  const config = {
    currency: "NGN",
    enabled: boolean(input.enabled, "finance pricing availability"),
    taxi: chargeRule(input.taxi),
    package: chargeRule(input.package),
    errand: chargeRule(input.errand),
    food: {
      enabled: boolean(food.enabled, "food delivery pricing"),
      serviceRateBps: integer(food.serviceRateBps, "food service percentage", 0, 10000),
      restaurantCommissionBps: integer(
        food.restaurantCommissionBps,
        "restaurant commission",
        0,
        10000,
      ),
      bandPriceKobo: kobo(food.bandPriceKobo),
      maxDistanceMetres:
        food.maxDistanceMetres === null
          ? null
          : integer(food.maxDistanceMetres, "maximum delivery distance", 1),
      deliveryServiceCharge: chargeRule(food.deliveryServiceCharge),
    },
    subscriptions: {
      taxi: subscriptionRule(input.subscriptions?.taxi),
      rider: subscriptionRule(input.subscriptions?.rider),
    },
    withdrawal: {
      enabled: boolean(withdrawal.enabled, "withdrawal processing"),
      mode: withdrawal.mode,
      minKobo: kobo(withdrawal.minKobo),
      maxKobo: withdrawal.maxKobo === null ? null : kobo(withdrawal.maxKobo),
      feeKobo: kobo(withdrawal.feeKobo),
      dailyLimitKobo: kobo(withdrawal.dailyLimitKobo),
    },
    cash: {
      enabled: boolean(input.cash.enabled, "cash collections"),
      blockWithdrawalsForDebt: boolean(
        input.cash.blockWithdrawalsForDebt,
        "cash debt policy",
      ),
    },
  };
  if (config.withdrawal.mode !== "MANUAL")
    throw financialError(
      "Automatic payouts are unavailable until an approved payout integration is activated",
    );
  if (
    config.withdrawal.maxKobo !== null &&
    config.withdrawal.maxKobo < config.withdrawal.minKobo
  )
    throw financialError("Maximum withdrawal must cover minimum withdrawal");
  return config;
}
export function serviceCharge(baseKobo, rule) {
  kobo(baseKobo);
  if (!rule.enabled) return 0;
  const calculated =
    rule.type === "fixed" ? rule.fixedKobo : basisPoints(baseKobo, rule.rateBps);
  return Math.min(
    rule.maxKobo ?? Number.MAX_SAFE_INTEGER,
    Math.max(rule.minKobo, calculated),
  );
}
export function allocateRefund(snapshot, amountKobo) {
  kobo(amountKobo, { positive: true });
  kobo(snapshot.totalKobo, { positive: true });
  const portions = ["partnerKobo", "restaurantKobo", "platformKobo"].map((key, index) => {
    const weight = kobo(snapshot[key]);
    const product = BigInt(amountKobo) * BigInt(weight);
    return {
      key,
      index,
      weight,
      value: Number(product / BigInt(snapshot.totalKobo)),
      remainder: product % BigInt(snapshot.totalKobo),
    };
  });
  if (
    amountKobo > snapshot.totalKobo ||
    portions.reduce((sum, row) => sum + BigInt(row.weight), 0n) !==
      BigInt(snapshot.totalKobo)
  )
    throw financialError("Refund does not match the recorded allocation", 409);
  let remaining = amountKobo - portions.reduce((sum, row) => sum + row.value, 0);
  const ranked = [...portions].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (const row of ranked)
    if (remaining && row.value < row.weight) {
      row.value++;
      remaining--;
    }
  if (remaining) throw financialError("Refund rounding requires reconciliation", 409);
  return Object.fromEntries(portions.map((row) => [row.key, row.value]));
}
export function priceAllocation(config, service, values) {
  if (!config.enabled || !["taxi", "food", "package", "errand"].includes(service))
    throw financialError("This financial pricing is not enabled", 409);
  if (service === "food") {
    if (
      !config.food.enabled ||
      values.distanceSource !== "driving" ||
      !Number.isSafeInteger(values.roadDistanceMetres) ||
      values.roadDistanceMetres < 1
    )
      throw financialError(
        "A verified driving-route quote is required for food checkout",
        409,
      );
    if (
      config.food.maxDistanceMetres !== null &&
      values.roadDistanceMetres > config.food.maxDistanceMetres
    )
      throw financialError(
        "The delivery location is outside the configured service distance",
      );
    const subtotalKobo = kobo(values.subtotalKobo);
    const bands = Math.ceil(values.roadDistanceMetres / 5000);
    const partnerKobo = kobo(bands * config.food.bandPriceKobo);
    const foodFeeKobo = basisPoints(subtotalKobo, config.food.serviceRateBps);
    const deliveryServiceChargeKobo = serviceCharge(
      partnerKobo,
      config.food.deliveryServiceCharge,
    );
    const commissionKobo = basisPoints(
      subtotalKobo,
      values.restaurantCommissionBps ?? config.food.restaurantCommissionBps,
    );
    return {
      currency: "NGN",
      subtotalKobo,
      partnerKobo,
      restaurantKobo: subtotalKobo - commissionKobo,
      platformKobo: kobo(foodFeeKobo + deliveryServiceChargeKobo + commissionKobo),
      foodFeeKobo,
      deliveryServiceChargeKobo,
      commissionKobo,
      totalKobo: kobo(
        subtotalKobo + partnerKobo + foodFeeKobo + deliveryServiceChargeKobo,
      ),
      bands,
      roadDistanceMetres: values.roadDistanceMetres,
      distanceSource: "driving",
    };
  }
  const partnerKobo = kobo(values.partnerFareKobo);
  const platformKobo = serviceCharge(partnerKobo, config[service]);
  return {
    currency: "NGN",
    partnerKobo,
    platformKobo,
    restaurantKobo: 0,
    totalKobo: kobo(partnerKobo + platformKobo),
    purchaseBudgetKobo: service === "errand" ? kobo(values.purchaseBudgetKobo ?? 0) : 0,
  };
}

export class FinancialPricing {
  constructor(ledger) {
    this.ledger = ledger;
    this.db = ledger.db;
  }
  history() {
    return this.db
      .prepare(
        "SELECT * FROM finance_pricing WHERE environment=? ORDER BY effective_at DESC,rowid DESC",
      )
      .all(this.ledger.environment)
      .map((row) => ({ ...row, config: JSON.parse(row.document), document: undefined }));
  }
  current(at = this.ledger.now()) {
    const row = this.db
      .prepare(
        "SELECT * FROM finance_pricing WHERE environment=? AND effective_at<=? ORDER BY effective_at DESC,rowid DESC LIMIT 1",
      )
      .get(this.ledger.environment, at);
    return row
      ? { id: row.id, effectiveAt: row.effective_at, config: JSON.parse(row.document) }
      : null;
  }
  require() {
    const current = this.current();
    if (!current?.config.enabled)
      throw financialError(
        "Admin must configure and enable financial pricing before this operation",
        409,
      );
    return current;
  }
  publish(actor, input) {
    const config = validateFinancialPricing(input.config);
    const effectiveAt =
      input.effectiveAt === "now" ? this.ledger.now() : Date.parse(input.effectiveAt);
    if (!Number.isSafeInteger(effectiveAt) || effectiveAt < this.ledger.now() - 1000)
      throw financialError("Pricing cannot be backdated");
    return this.ledger.atomic(() => {
      const id = randomUUID();
      const previous = this.current();
      this.ledger.audit(
        actor,
        "FINANCIAL_PRICING_PUBLISHED",
        id,
        previous,
        { config, effectiveAt },
        input.reason,
      );
      this.db
        .prepare("INSERT INTO finance_pricing VALUES (?,?,?,?,?,?,?)")
        .run(
          id,
          this.ledger.environment,
          effectiveAt,
          this.ledger.now(),
          actor,
          input.reason,
          canonical(config),
        );
      return { id, effectiveAt, config };
    });
  }
  quote(service, values) {
    const pricing = this.require();
    return {
      pricingId: pricing.id,
      pricingEffectiveAt: pricing.effectiveAt,
      cashEnabled: pricing.config.cash.enabled,
      ...priceAllocation(pricing.config, service, values),
    };
  }
}
