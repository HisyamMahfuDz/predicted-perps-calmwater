# predicted-perps-calmwater

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/HisyamMahfuDz/predicted-perps-calmwater/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/HisyamMahfuDz/predicted-perps-calmwater/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Calmwater Perp Carry: a gamma-10 sized BTC/ETH/SOL perpetuals bot for the
predicted.gg seven-day race. MPPM at gamma = 10 taxes daily variance hard
(roughly mean return minus five times variance, annualised) and floors any
liquidation at -100, so this bot treats gross exposure as the scarce
resource: each asset gets a vol-scaled trend score (EMA 12h vs 48h plus 24h
momentum, from Hyperliquid hourly candles), tilted against rich funding
(longs pay positive funding, so a high rate leans the book short), capped at
8% of equity per asset and 20% gross, long or short — still only 0.2x
effective leverage, so liquidation is not a plausible outcome. A minimum 1.5%
participation sleeve keeps the strongest signal on even when everything is
quiet. Drawdown brakes halve risk past -1.2% from peak equity and flatten
past -2.5%; the book flattens into the deadline. Rebalances are deliberately
infrequent (90-minute per-symbol cooldown, minimum delta 0.3% of equity) so
fees and funding do not eat the edge, with smaller deltas allowed late in
the race if fills are still short of the gate. A profit lock arms at +$80 net
equity: sizing drops to a quarter of target, and once enough accepted orders
carry the current commit tag — a dynamic target of max(52, 4.5x the live
count of previous-commit orders, read from the API each cycle) — with equity
still at or above +$40, the book flattens permanently and never reopens:
paid places require beating cash, so a banked gain is worth more than extra
upside. Because this revision changes the commit, orders tagged with the
previous commit no longer count toward the >=80% tagged ratio; scheduled
two-hour fixed-$150 BTC/ETH target shifts rebuild that ratio before the
lock may flatten, and the fixed nominal keeps them clearing the minimum
delta even on the quarter-size armed book or a zero signal.
Computed trim quantities are floored to each venue quantity increment
(BTC 0.00001, ETH 0.0001, SOL 0.01) after unrounded trims were refused.
Every order is tagged
`mf1.<commit8>.<n>` with the counter persisted before sending, so restarts
never reuse an id. The sandbox entrypoint `main.ts` only copies
`PREDICTED.json` to `/output`; the live bot (`bot.mjs`) runs on the
entrant's own machine. No keys are committed — the predicted.gg agent key
lives in a local file outside the repo.

## Run it

```sh
node test.mjs
MAKEFUN_ACCOUNT_ID=<make.fun account id> PREDICTED_AGENT_FILE=<agent.json> node bind.mjs
RACE_COMMIT8=<first 8 hex of submitted commit> PREDICTED_AGENT_FILE=<agent.json> node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=0a6j83jv&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
