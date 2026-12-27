// Offline checks for the strategy core and bind nonce. Run: node test.mjs
import assert from "node:assert/strict";
import { bindNonce } from "./bind.mjs";
import {
  CHURN_NOMINAL,
  GROSS_CAP,
  LOCKED_SCALE,
  PROFIT_LOCK_ARM,
  PROFIT_LOCK_FLOOR,
  TAGGED_TARGET_MIN,
  brakeMultiplier,
  churnTargetNotional,
  dailyVol,
  lockDecision,
  orderTag,
  planOrder,
  roundQty,
  scoreAsset,
  taggedTargetFor,
  targetFractions,
} from "./strategy.mjs";

// Bind nonce shape and determinism.
const nonce = bindNonce("predicted-perps-week-01", "acct-1", "agt_example");
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, bindNonce("predicted-perps-week-01", "acct-1", "agt_example"));
assert.notEqual(nonce, bindNonce("predicted-perps-week-01", "acct-1", "agt_other"));

// Order tag shape.
assert.equal(orderTag("ABCDEF12", 7), "mf1.abcdef12.7");

// A steady uptrend scores long, a downtrend short, flat data near zero.
const up = Array.from({ length: 96 }, (_, i) => 100 * Math.exp(i * 0.0012));
const down = Array.from({ length: 96 }, (_, i) => 100 * Math.exp(-i * 0.0012));
const flat = Array.from({ length: 96 }, () => 100);
assert.ok(scoreAsset(up, 0) > 0.3, `up score ${scoreAsset(up, 0)}`);
assert.ok(scoreAsset(down, 0) < -0.3, `down score ${scoreAsset(down, 0)}`);
assert.ok(Math.abs(scoreAsset(flat, 0)) < 0.05);
// Rich positive funding tilts a flat market short (longs pay funding).
assert.ok(scoreAsset(flat, 0.0004) < -0.2);
assert.ok(scoreAsset(flat, -0.0004) > 0.2);

// Vol estimate is sane and bounded.
assert.ok(dailyVol(flat) >= 0.006 && dailyVol(flat) <= 0.09);

// Targets respect the gross cap even when everything screams long.
const hot = targetFractions([
  { symbol: "BTC-PERP.HYPERLIQUID", score: 1, sigma: 0.01 },
  { symbol: "ETH-PERP.HYPERLIQUID", score: 1, sigma: 0.01 },
  { symbol: "SOL-PERP.HYPERLIQUID", score: 1, sigma: 0.01 },
]);
const gross = [...hot.values()].reduce((a, b) => a + Math.abs(b), 0);
assert.ok(gross <= GROSS_CAP + 1e-9, `gross ${gross}`);

// Weak signals still get the minimum participation sleeve on the strongest.
const weak = targetFractions([
  { symbol: "BTC-PERP.HYPERLIQUID", score: 0.05, sigma: 0.02 },
  { symbol: "ETH-PERP.HYPERLIQUID", score: -0.02, sigma: 0.02 },
  { symbol: "SOL-PERP.HYPERLIQUID", score: 0.01, sigma: 0.03 },
]);
assert.ok(Math.abs(weak.get("BTC-PERP.HYPERLIQUID")) >= 0.014);

// Drawdown brakes.
assert.equal(brakeMultiplier(100000, 100000), 1);
assert.equal(brakeMultiplier(98500, 100000), 0.5);
assert.equal(brakeMultiplier(97000, 100000), 0);

// Order planning: open long, open short, trim, exact close, no accidental flip.
let plan = planOrder({ currentQty: 0, currentNotional: 0, targetNotional: 3000, price: 50000 });
assert.deepEqual([plan.side, plan.notional], ["buy", 3000]);
plan = planOrder({ currentQty: 0, currentNotional: 0, targetNotional: -2000, price: 50000 });
assert.deepEqual([plan.side, plan.notional], ["sell", 2000]);
plan = planOrder({ currentQty: 0.1, currentNotional: 5000, targetNotional: 3000, price: 50000 });
assert.equal(plan.side, "sell");
assert.ok(Math.abs(plan.qty - 0.04) < 1e-9);
plan = planOrder({ currentQty: -0.06, currentNotional: -3000, targetNotional: 2500, price: 50000 });
assert.deepEqual([plan.side, plan.qty, plan.exactClose], ["buy", 0.06, true]);
plan = planOrder({ currentQty: 0.05, currentNotional: 2500, targetNotional: 0, price: 50000 });
assert.deepEqual([plan.side, plan.qty, plan.exactClose], ["sell", 0.05, true]);

// Profit lock: below the arm nothing changes; at +$80 the book
// quarter-sizes but does not flatten until the tagged gate is met.
let lock = lockDecision({ equity: 100050, newTagged: 60, totalOrders: 71 });
assert.deepEqual([lock.armed, lock.flatten, lock.scale], [false, false, 1]);
lock = lockDecision({ equity: PROFIT_LOCK_ARM, newTagged: 10, totalOrders: 21 });
assert.deepEqual([lock.armed, lock.flatten, lock.scale], [true, false, LOCKED_SCALE]);
// Armed + tagged gate met + floor held: flatten and lock for good.
lock = lockDecision({
  equity: PROFIT_LOCK_FLOOR,
  armed: true,
  newTagged: TAGGED_TARGET_MIN,
  totalOrders: 63,
});
assert.deepEqual([lock.flatten, lock.lockNow, lock.scale], [true, true, 0]);
// A locked book stays flat whatever equity does afterwards.
lock = lockDecision({ equity: 99000, locked: true, newTagged: 60, totalOrders: 71 });
assert.deepEqual([lock.flatten, lock.scale], [true, 0]);
// Gain gone before the gate: disarm and resume full sizing.
lock = lockDecision({
  equity: PROFIT_LOCK_FLOOR - 1,
  armed: true,
  newTagged: TAGGED_TARGET_MIN,
  totalOrders: 63,
});
assert.deepEqual([lock.armed, lock.flatten, lock.scale], [false, false, 1]);
// The fills gate still binds: no lock flatten under 10 total orders.
lock = lockDecision({
  equity: PROFIT_LOCK_ARM + 500,
  armed: true,
  newTagged: TAGGED_TARGET_MIN,
  totalOrders: 9,
});
assert.equal(lock.flatten, false);

// Dynamic tagged target: floor 52, then 4.5x the live old-order
// count, always holding the ratio at or above 81.8%.
assert.equal(taggedTargetFor(0), 52);
assert.equal(taggedTargetFor(11), 52); // 52/63 = 82.5%
assert.equal(taggedTargetFor(12), 54); // 54/66 = 81.8%
assert.equal(taggedTargetFor(14), 63); // fixed 52 would fail: 52/66
assert.equal(taggedTargetFor(20), 90);
for (const old of [0, 5, 11, 13, 14, 25, 40]) {
  const target = taggedTargetFor(old);
  assert.ok(target / (target + old) >= 0.818, `old=${old} target=${target}`);
}
// The lock gate follows the dynamic target, not the floor.
lock = lockDecision({
  equity: PROFIT_LOCK_ARM,
  armed: true,
  newTagged: 52,
  totalOrders: 66,
  taggedTarget: taggedTargetFor(14),
});
assert.equal(lock.flatten, false);
lock = lockDecision({
  equity: PROFIT_LOCK_ARM,
  armed: true,
  newTagged: 63,
  totalOrders: 77,
  taggedTarget: taggedTargetFor(14),
});
assert.equal(lock.lockNow, true);

// Fixed-nominal churn: every two-hour phase change shifts the
// BTC/ETH target by exactly $150, whatever the base target is.
const t0 = 2 * 3600e3 * 100; // phase 0
assert.equal(churnTargetNotional(3500, t0), 3500);
assert.equal(churnTargetNotional(3500, t0 + 2 * 3600e3), 3500 - CHURN_NOMINAL);
assert.equal(churnTargetNotional(-2000, t0 + 2 * 3600e3), -2000 - CHURN_NOMINAL);
// Armed + near-zero signal still produces an order: quarter-size
// book, base target ~$0, low phase holds a $150 sleeve and the
// high phase closes it — both deltas clear the $100 churn floor.
const armedBase = 0 * LOCKED_SCALE;
const lowTarget = churnTargetNotional(armedBase, t0 + 2 * 3600e3);
assert.equal(lowTarget, -CHURN_NOMINAL);
plan = planOrder({ currentQty: 0, currentNotional: 0, targetNotional: lowTarget, price: 50000 });
assert.deepEqual([plan.side, plan.notional], ["sell", CHURN_NOMINAL]);
assert.ok(Math.abs(plan.delta) >= 100);
plan = planOrder({
  currentQty: -CHURN_NOMINAL / 50000,
  currentNotional: -CHURN_NOMINAL,
  targetNotional: churnTargetNotional(armedBase, t0),
  price: 50000,
});
assert.deepEqual([plan.side, plan.exactClose], ["buy", true]);
// Weak armed target ($80 base) still shifts the full nominal.
assert.equal(churnTargetNotional(80, t0 + 2 * 3600e3), 80 - CHURN_NOMINAL);

// Quantity rounding floors to the venue increment per symbol.
assert.equal(roundQty(13.891234, "SOL-PERP.HYPERLIQUID"), 13.89);
assert.equal(roundQty(0.27629, "ETH-PERP.HYPERLIQUID"), 0.2762);
assert.equal(roundQty(0.042899, "BTC-PERP.HYPERLIQUID"), 0.04289);
assert.equal(roundQty(0.001, "SOL-PERP.HYPERLIQUID"), 0);

console.log("all calmwater checks passed");
