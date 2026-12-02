# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/karmilanerila/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/karmilanerila/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trading bot for make.fun's 24-hour stocks race. It trades NVDAx, QQQx, SPYx and TSLAx minute by minute on their Solana DEX prices, starting from $1,000 of paper money.

Strategy: 4-hour Donchian breakout. One-minute moves are noise against a ~42 bps round-trip cost, so the bot only acts on 4-hour structure: it buys when the close breaks above the highest close of the prior 240 bars, exits when the close falls below the lowest close of the prior 60 bars or 1.2% under the peak since entry, and once per entry sells half when the position is up 1.5% on its filled cost. Each asset gets at most 25% of equity. No clock, no randomness, no network — the same bars always produce the same orders.

Local grade on the published dev window: net PnL +$4.52, 22 trades, max drawdown 0.77%, deterministic across two runs.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout: it reads one JSON line per minute bar and answers with buy/sell orders.

---

<sub>Entered on [make.fun](https://make.fun/?ref=h379tqrk&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
