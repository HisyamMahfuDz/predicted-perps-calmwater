// Offline checks for the strategy core and bind nonce. Run: node test.mjs
import assert from "node:assert/strict";
import { bindNonce } from "./bind.mjs";
import {
  GROSS_CAP,
  brakeMultiplier,
  dailyVol,
  orderTag,
  planOrder,
  scoreAsset,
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

console.log("all calmwater checks passed");
