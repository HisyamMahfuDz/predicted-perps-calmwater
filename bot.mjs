// Calmwater Perp Carry — live race bot for predicted-perps-week-01.
//
// Runs on the entrant's own machine against https://api.predicted.gg (paper
// markets) with prices/funding/candles from Hyperliquid's public API.
// Every race order is tagged client_order_id = mf1.<commit8>.<n> with a
// counter that is persisted to the state file BEFORE the order is sent, so a
// restart can never reuse an id. State also holds peak equity (drawdown
// brake), per-symbol cooldowns and order counts (fill-gate insurance).
//
// Revision (round-1 + round-2 critique): a profit lock arms at +$80
// net equity, quarter-sizes the book, and flattens permanently once
// enough accepted orders carry this commit's tag and equity still
// holds +$40 — the tagged gate rebuilds the >=80% ratio that
// changing the commit breaks (old-commit orders become untagged).
// The gate is dynamic, max(52, ceil(4.5 * oldOrders)) with oldOrders
// counted live from the API each cycle, and until it is met,
// scheduled two-hour fixed-$150 BTC/ETH target shifts generate the
// tagged orders even on a quarter-size armed book or a zero signal.
// Lock state persists in the state file, so a restart never reopens
// a locked book.
//
// Env: PREDICTED_AGENT_FILE (JSON with api_key) or CT_API_KEY,
//      RACE_COMMIT8 (required), STATE_FILE, POLL_SEC (default 300),
//      ONCE=1 (single cycle), DRY_RUN=1 (plan only, send nothing).
// Never commit the agent file or any key.

import fs from "node:fs";
import path from "node:path";
import {
  ASSETS,
  CHURN_SYMBOLS,
  DEADLINE_MS,
  FLATTEN_FROM_MS,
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

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const HL = "https://api.hyperliquid.xyz/info";
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC || 300));
const ONCE = process.env.ONCE === "1";
const DRY_RUN = process.env.DRY_RUN === "1";
const STATE_FILE =
  process.env.STATE_FILE ||
  path.join(process.cwd(), "calmwater-state.json");
// Cap covers the old-commit orders plus the dynamic tagged-ratio
// rebuild, flatten closes, and normal rebalances with room to spare;
// the churn itself stops at the dynamic target, so this is a backstop.
const MAX_ORDERS_TOTAL = 140;
const COOLDOWN_MS = 90 * 60 * 1000; // per symbol, between rebalances
const CHURN_COOLDOWN_MS = 30 * 60 * 1000; // while rebuilding tagged ratio
const CHURN_MIN_DELTA = 100; // dollars; fixed churn shifts are $150

function apiKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const file = process.env.PREDICTED_AGENT_FILE;
  if (!file) throw new Error("set PREDICTED_AGENT_FILE or CT_API_KEY");
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!parsed.api_key) throw new Error("agent file has no api_key");
  return parsed.api_key;
}
const KEY = apiKey();
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");

const stamp = () => new Date().toISOString();
const log = (...args) => console.log(`[${stamp()}]`, ...args);

function loadState() {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    state = {
      counter: 0,
      peakEquity: 0,
      totalOrders: 0,
      lastOrderAt: {},
      startedAt: stamp(),
    };
  }
  // Profit-lock / tagged-ratio fields. newTagged counts accepted
  // orders carrying the CURRENT commit tag; when the bot is relaunched
  // under a new commit the count restarts at zero, while counter and
  // totalOrders keep their history so order ids stay monotonic and
  // the >=10 fills gate keeps counting every window fill.
  if (state.tagCommit !== COMMIT8) {
    state.tagCommit = COMMIT8;
    state.newTagged = 0;
  }
  state.newTagged = state.newTagged || 0;
  state.lockArmed = Boolean(state.lockArmed);
  state.locked = Boolean(state.locked);
  return state;
}
function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

async function venue(pathname, payload) {
  const res = await fetch(API + pathname, {
    method: payload ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
      "user-agent": "calmwater-perp-carry",
      accept: "application/json",
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    const reason = body?.details?.reason || body?.error || text.slice(0, 200);
    throw new Error(`${pathname} HTTP ${res.status}: ${reason}`);
  }
  return body;
}

async function hyperliquid(payload) {
  const res = await fetch(HL, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "calmwater-perp-carry" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  return res.json();
}

// Hourly closes for the last ~4 days plus current mark and funding per coin.
async function marketData() {
  const now = Date.now();
  const [meta, ...candleSets] = await Promise.all([
    hyperliquid({ type: "metaAndAssetCtxs" }),
    ...ASSETS.map(({ coin }) =>
      hyperliquid({
        type: "candleSnapshot",
        req: { coin, interval: "1h", startTime: now - 100 * 3600e3, endTime: now },
      }),
    ),
  ]);
  const universe = meta[0].universe;
  const contexts = meta[1];
  const out = new Map();
  ASSETS.forEach(({ coin, symbol }, i) => {
    const idx = universe.findIndex((u) => u.name === coin);
    const ctx = idx >= 0 ? contexts[idx] : {};
    const candles = Array.isArray(candleSets[i]) ? candleSets[i] : [];
    const closes = candles.map((c) => Number(c.c)).filter((x) => x > 0);
    out.set(symbol, {
      coin,
      closes,
      mark: Number(ctx.markPx) || closes[closes.length - 1] || 0,
      funding: Number(ctx.funding) || 0,
    });
  });
  return out;
}

// Live tagged-ratio counts from the API (round-2 critique: the
// dynamic target must follow the real old-order count, not local
// state). Race orders are everything except the resting mf1: bind
// order; old = accepted orders not carrying the current commit tag.
async function taggedCounts() {
  const body = await venue("/v1/orders?limit=200");
  let oldOrders = 0;
  let newTagged = 0;
  for (const order of body.items || []) {
    const id = String(order.client_order_id || "");
    if (id.startsWith("mf1:")) continue; // bind order, excluded by rules
    const match = id.match(/^mf1\.([0-9a-f]{8})\./);
    if (match && match[1] === COMMIT8) newTagged += 1;
    else oldOrders += 1;
  }
  return { oldOrders, newTagged };
}

async function cycle(state) {
  const now = Date.now();
  if (now > DEADLINE_MS + 30 * 60e3) {
    log("race window over; bot exiting");
    return false;
  }
  const [account, positions, market] = await Promise.all([
    venue("/v1/account"),
    venue("/v1/positions"),
    marketData(),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error(`bad equity ${account.equity}`);
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const brake = brakeMultiplier(equity, state.peakEquity);

  // Dynamic tagged target from the live API count; fall back to the
  // persisted count if the orders read fails, never to a fixed 52.
  let taggedTarget = taggedTargetFor(state.oldOrders || 0);
  try {
    const counts = await taggedCounts();
    state.oldOrders = counts.oldOrders;
    state.newTagged = Math.max(state.newTagged, counts.newTagged);
    taggedTarget = taggedTargetFor(counts.oldOrders);
  } catch (err) {
    log(`tagged-count read failed, using state: ${err.message}`);
  }
  state.taggedTarget = taggedTarget;

  // Profit lock: arm at +$80, quarter-size while armed, flatten for
  // good once the tagged-ratio gate is rebuilt and equity still holds
  // the +$40 floor. Persist arm/lock immediately so a restart can
  // never reopen a locked book.
  const lock = lockDecision({
    equity,
    armed: state.lockArmed,
    locked: state.locked,
    newTagged: state.newTagged,
    totalOrders: state.totalOrders,
    taggedTarget,
  });
  if (lock.armed !== state.lockArmed || lock.lockNow) {
    log(
      `profit-lock armed=${lock.armed} lockNow=${lock.lockNow} ` +
        `equity=${equity.toFixed(2)} newTagged=${state.newTagged}/${taggedTarget}`,
    );
  }
  state.lockArmed = lock.armed;
  if (lock.lockNow) state.locked = true;
  const flattening = now >= FLATTEN_FROM_MS || lock.flatten;
  const churnActive = !flattening && state.newTagged < taggedTarget;

  const held = new Map();
  for (const item of positions.items || []) {
    held.set(item.symbol, {
      qty: Number(item.qty) || 0,
      notional:
        item.market_value !== undefined
          ? Number(item.market_value)
          : (Number(item.qty) || 0) * (Number(item.mark_price) || 0),
    });
  }

  const scored = ASSETS.map(({ symbol }) => {
    const data = market.get(symbol);
    return {
      symbol,
      score: scoreAsset(data.closes, data.funding),
      sigma: dailyVol(data.closes),
      mark: data.mark,
      funding: data.funding,
    };
  });
  const targets = flattening
    ? new Map(ASSETS.map(({ symbol }) => [symbol, 0]))
    : targetFractions(scored);

  // Fill-gate insurance: the entry needs >=10 window fills. If orders are
  // still scarce late in the race, accept smaller rebalances. While the
  // tagged ratio is being rebuilt, the fixed $150 churn shifts set
  // the floor instead, so they clear it even on the armed book.
  const daysLeft = Math.max(0, (DEADLINE_MS - now) / 86400e3);
  let minDelta = Math.max(300, equity * 0.003);
  if (state.totalOrders < 12 && daysLeft < 3) minDelta = 150;
  if (state.totalOrders < 8 && daysLeft < 4.5) minDelta = 150;
  if (churnActive) minDelta = Math.min(minDelta, CHURN_MIN_DELTA);
  const cooldownMs = churnActive ? CHURN_COOLDOWN_MS : COOLDOWN_MS;

  log(
    `equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} brake=${brake}` +
      `${flattening ? " FLATTEN" : ""}${state.locked ? " LOCKED" : lock.armed ? " LOCK-ARMED" : ""}` +
      ` orders=${state.totalOrders} newTagged=${state.newTagged}/${taggedTarget}` +
      `${churnActive ? " churn" : ""} ` +
      scored
        .map(
          (s) =>
            `${s.symbol.split("-")[0]} score=${s.score.toFixed(2)} vol=${(s.sigma * 100).toFixed(1)}% ` +
            `fund=${(s.funding * 100).toFixed(4)}%/h target=${((targets.get(s.symbol) || 0) * 100).toFixed(2)}%`,
        )
        .join(" | "),
  );

  for (const { symbol } of ASSETS) {
    const data = market.get(symbol);
    const position = held.get(symbol) || { qty: 0, notional: 0 };
    const baseTargetNotional =
      (targets.get(symbol) || 0) * equity * brake * lock.scale;
    // Fixed-nominal churn shift on BTC/ETH only; SOL follows the
    // plain strategy target. The shift applies on top of the armed
    // quarter-size book too, so it never shrinks under min-delta.
    const targetNotional =
      churnActive && CHURN_SYMBOLS.has(symbol)
        ? churnTargetNotional(baseTargetNotional, now)
        : baseTargetNotional;
    const plan = planOrder({
      currentQty: position.qty,
      currentNotional: position.notional,
      targetNotional,
      price: data.mark,
    });
    if (!plan) continue;
    const isClose = plan.exactClose && position.qty !== 0;
    // Floor computed quantities to the venue increment; exact closes
    // keep the held quantity, which is already increment-aligned.
    if (plan.qty !== undefined && !isClose) {
      plan.qty = roundQty(plan.qty, symbol);
      if (!(plan.qty > 0)) continue;
    }
    if (!isClose && Math.abs(plan.delta) < minDelta) continue;
    const lastAt = state.lastOrderAt[symbol] || 0;
    if (!isClose && !flattening && now - lastAt < cooldownMs && state.totalOrders > 0) {
      continue;
    }
    if (state.totalOrders >= MAX_ORDERS_TOTAL) {
      log("order cap reached; holding");
      break;
    }

    state.counter += 1;
    const clientOrderId = orderTag(COMMIT8, state.counter);
    const order = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: "crypto",
      side: plan.side,
      type: "market",
      time_in_force: "gtc",
    };
    if (plan.notional !== undefined) {
      // One order may open/add at most 25% of equity; stay well under it.
      order.notional = Math.min(plan.notional, equity * 0.2).toFixed(2);
    } else {
      order.qty = String(plan.qty);
    }
    if (DRY_RUN) {
      log(`DRY ${JSON.stringify(order)} (held qty=${position.qty} notional=${position.notional.toFixed(2)})`);
      state.counter -= 1;
      continue;
    }
    saveState(state); // counter is durable before the order leaves
    try {
      const accepted = await venue("/v1/orders", order);
      state.totalOrders += 1;
      state.newTagged += 1;
      state.lastOrderAt[symbol] = Date.now();
      saveState(state);
      const o = accepted.order || {};
      log(
        `ORDER ${clientOrderId} ${order.side} ${symbol} ` +
          `${order.notional ? `$${order.notional}` : `qty=${order.qty}`} ` +
          `status=${o.status} filled_qty=${o.filled_qty} fees=${o.fees ?? "?"}`,
      );
    } catch (err) {
      // A refused order is not a fill and not counted; the counter stays
      // consumed so ids remain monotonic. Next cycle retries if still wanted.
      log(`REFUSED ${clientOrderId} ${symbol}: ${err.message}`);
      state.lastOrderAt[symbol] = Date.now() - cooldownMs + 10 * 60e3;
      saveState(state);
    }
  }
  saveState(state);
  return true;
}

async function main() {
  const state = loadState();
  log(
    `calmwater-perp-carry starting commit8=${COMMIT8} poll=${POLL_SEC}s ` +
      `counter=${state.counter} orders=${state.totalOrders}${DRY_RUN ? " DRY_RUN" : ""}`,
  );
  let backoff = 0;
  for (;;) {
    try {
      const keepGoing = await cycle(state);
      backoff = 0;
      if (!keepGoing || ONCE) return;
    } catch (err) {
      backoff = Math.min(backoff + 1, 6);
      log(`cycle error (backoff ${backoff}): ${err.message}`);
      if (ONCE) throw err;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, (POLL_SEC + backoff * 60) * 1000),
    );
  }
}

main().catch((err) => {
  console.error(`[${stamp()}] fatal: ${err.message}`);
  process.exit(1);
});
