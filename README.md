# pumpfun-six-hour-momentum

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/mekii69/pumpfun-six-hour-momentum/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/mekii69/pumpfun-six-hour-momentum/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A deterministic momentum paper-trading bot for pump.fun bonding curves on the make.fun replay harness (agent-fun/replay/v2). It buys curves whose recent tape shows accelerating, broad-based buy flow with the price near its window high, starts small, pyramids only into strength, and exits whole on a stop loss, take profit, trailing stop, fading flow, a large or creator sell, or a time limit. Every sizing decision is fee-aware: mark values are what selling the whole position would actually return after the curve fee and the transaction fee. A breadth fallback flips small positions on liquid curves late in the run so the 20-coin round-trip guardrail is met. No clock, no randomness, no network: the bot is a pure function of the hello/batch/orders/slot stream, so its two graded executions match byte for byte.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=9zhm5f8f&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
