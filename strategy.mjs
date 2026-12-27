// Calmwater Perp Carry — strategy core (pure functions, no I/O).
//
// Scoring is MPPM at gamma = 10 over UTC daily splits, which is roughly
//   365 * (mean daily return - 5 * daily variance)
// so variance is taxed hard and one liquidation floors the entry at -100.
// The sizing below therefore treats gross exposure as the scarce resource:
// a vol-scaled trend score per asset, a small gross cap, a funding-carry
// tilt, and drawdown brakes. Nothing here ever asks for leverage heroics:
// the whole book is at most GROSS_CAP of equity, long or short.

export const ASSETS = [
  { coin: "BTC", symbol: "BTC-PERP.HYPERLIQUID" },
  { coin: "ETH", symbol: "ETH-PERP.HYPERLIQUID" },
  { coin: "SOL", symbol: "SOL-PERP.HYPERLIQUID" },
];

export const GROSS_CAP = 0.2; // max |long| + |short| as a fraction of equity
export const PER_ASSET_CAP = 0.08;
export const MIN_GROSS = 0.015; // minimum participation sleeve (see below)
export const DEADLINE_MS = Date.parse("2027-01-02T23:48:00Z");
export const FLATTEN_FROM_MS = Date.parse("2027-01-02T20:48:00Z");

export function ema(values, span) {
  if (!values.length) return NaN;
  const k = 2 / (span + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

// Daily volatility estimate from hourly closes (log returns, sqrt(24) scale).
export function dailyVol(hourlyCloses) {
  const rets = [];
  for (let i = 1; i < hourlyCloses.length; i++) {
    if (hourlyCloses[i] > 0 && hourlyCloses[i - 1] > 0) {
      rets.push(Math.log(hourlyCloses[i] / hourlyCloses[i - 1]));
    }
  }
  if (rets.length < 12) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  const daily = Math.sqrt(variance * 24);
  return Math.min(0.09, Math.max(0.006, daily));
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Signed conviction in [-1, 1] for one asset.
// Trend: EMA12h vs EMA48h gap, normalised by half a daily sigma so a gap of
// one typical day's move is already a strong signal. Momentum: 24h return in
// daily-sigma units, half weight. Carry: hourly funding is paid by longs when
// positive, so a rich positive funding rate tilts the score short (and a
// negative rate tilts it long) — at 0.01%/h the tilt is about 0.25.
export function scoreAsset(hourlyCloses, fundingHourly) {
  if (!hourlyCloses || hourlyCloses.length < 30) return 0;
  const sigma = dailyVol(hourlyCloses);
  const fast = ema(hourlyCloses, 12);
  const slow = ema(hourlyCloses, 48);
  const trend = slow > 0 ? (fast - slow) / slow : 0;
  const dayAgo = hourlyCloses[hourlyCloses.length - 25] ?? hourlyCloses[0];
  const last = hourlyCloses[hourlyCloses.length - 1];
  const momentum = dayAgo > 0 ? last / dayAgo - 1 : 0;
  const funding = Number.isFinite(fundingHourly) ? fundingHourly : 0;
  const raw =
    Math.tanh(trend / (0.55 * sigma)) * 0.75 +
    Math.tanh(momentum / (1.1 * sigma)) * 0.45 -
    clamp(funding / 0.0004, -1, 1) * 0.3;
  return clamp(raw, -1, 1);
}

// Target signed fraction of equity per symbol.
// Each asset gets PER_ASSET_CAP * score * volScale, where volScale shrinks
// high-vol assets (target ~2%/day reference vol). The book is then scaled
// down to GROSS_CAP if needed. If every signal is weak the strongest one is
// still given a MIN_GROSS sleeve: at 1.5% of equity the daily sigma it adds
// is ~0.03%, the gamma-10 variance tax on that is negligible, and it keeps
// the entry genuinely participating instead of sitting out the whole race.
export function targetFractions(scored) {
  // scored: [{symbol, score, sigma}]
  const targets = new Map();
  for (const { symbol, score, sigma } of scored) {
    const volScale = clamp(0.02 / Math.max(sigma, 0.006), 0.45, 1.2);
    targets.set(symbol, clamp(PER_ASSET_CAP * score * volScale, -PER_ASSET_CAP, PER_ASSET_CAP));
  }
  let gross = [...targets.values()].reduce((a, b) => a + Math.abs(b), 0);
  if (gross > GROSS_CAP) {
    const scale = GROSS_CAP / gross;
    for (const [symbol, frac] of targets) targets.set(symbol, frac * scale);
    gross = GROSS_CAP;
  }
  if (gross < MIN_GROSS && scored.length) {
    const strongest = [...scored].sort((a, b) => Math.abs(b.score) - Math.abs(a.score))[0];
    if (strongest && strongest.score !== 0) {
      const sign = Math.sign(strongest.score);
      targets.set(strongest.symbol, sign * MIN_GROSS);
    }
  }
  return targets;
}

// Drawdown brake multiplier from peak equity. Halve risk past -1.2% from the
// peak, go flat past -2.5%: with gamma=10 a deep daily loss costs far more
// than the return it was chasing.
export function brakeMultiplier(equity, peakEquity) {
  if (!(peakEquity > 0) || !(equity > 0)) return 1;
  const drawdown = 1 - equity / peakEquity;
  if (drawdown >= 0.025) return 0;
  if (drawdown >= 0.012) return 0.5;
  return 1;
}

// Decide the single order that moves a position toward its target notional.
// currentQty is signed (negative = short), currentNotional signed dollars.
// Crossing through zero is done as an exact close first; the next cycle
// opens the other side, so no order ever flips a position by accident.
export function planOrder({ currentQty, currentNotional, targetNotional, price }) {
  const delta = targetNotional - currentNotional;
  if (!Number.isFinite(delta) || !(price > 0)) return null;
  const held = Math.abs(currentQty);
  if (held > 0 && Math.sign(targetNotional) !== Math.sign(currentQty)) {
    // Target is flat or the opposite side: close exactly what is held.
    return {
      side: currentQty > 0 ? "sell" : "buy",
      qty: held,
      exactClose: true,
      delta,
    };
  }
  if (held > 0 && Math.abs(targetNotional) < Math.abs(currentNotional)) {
    // Trimming the same side: sell/buy back the excess quantity.
    const excessQty = Math.min(held, Math.abs(delta) / price);
    if (excessQty <= 0) return null;
    return {
      side: currentQty > 0 ? "sell" : "buy",
      qty: excessQty,
      exactClose: Math.abs(targetNotional) < 1,
      delta,
    };
  }
  // Opening or adding on the same side (or from flat): notional order.
  return {
    side: delta > 0 ? "buy" : "sell",
    notional: Math.abs(delta),
    exactClose: false,
    delta,
  };
}

export function orderTag(commit8, counter) {
  return `mf1.${String(commit8).toLowerCase()}.${counter}`;
}
