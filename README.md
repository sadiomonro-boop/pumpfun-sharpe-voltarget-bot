# pumpfun-sharpe-voltarget-bot

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/sadiomonro-boop/pumpfun-sharpe-voltarget-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/sadiomonro-boop/pumpfun-sharpe-voltarget-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A deterministic, volatility-targeted, four-sleeve paper-trading bot for pump.fun bonding curves, built for make.fun's Pump.fun Sharpe Sprint (hourly Sharpe ratio, 10 SOL paper capital). Four entry sleeves (fresh-launch momentum, dip reversion, breakout, steady accumulation) share one risk engine: every trade is sized inversely to the mint's recent realized volatility, entries require dispersed organic retail flow, profits are banked early (+7% sell half, +14% sell the rest, trailing exit), losses are cut at -4%, and a drawdown governor halves size past 1.5% drawdown and blocks new entries past 3%. Fully deterministic — no clock, no environment, no unseeded randomness — so the harness's two runs produce byte-identical action logs.

Dev result (24h dev window, grade-local): Sharpe -0.696, net PnL -0.146 SOL, max drawdown 1.46%, 359 fills over 87 distinct mints, 151 round trips, win rate 29.1%. The strategy did not reach the +1.0 Sharpe target: every sleeve variant graded net-negative on dev, and the 20-copy stress test lost money on all 20 copies (median -0.17 SOL). See BUILD-REPORT.json for the full honest accounting, including the per-sleeve ablation and both planned iterations.

## Run it

```sh
node main.ts
```

Requires Node 22.18 or later (runs TypeScript as-is, no install). The bot speaks agent-fun/replay/v2 on stdin/stdout: the harness sends `hello`, then `batch` messages, then `done`; the bot answers one reply per batch, echoing its `seq`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
