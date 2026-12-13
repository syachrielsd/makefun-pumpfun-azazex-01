# Pump.fun Paper Sprint Bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/syachrielsd/makefun-pumpfun-azazex-01/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/syachrielsd/makefun-pumpfun-azazex-01/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the make.fun Pump.fun Paper Sprint, built for
[make.fun](https://make.fun). It speaks the agent-fun/replay/v2 protocol directly
(hello, then one batch per slot, replying with orders) with zero dependencies.

Strategy: creator-signal runner concentration. Aggregate analysis showed generic
momentum, dip-scalping, sniping and low-slippage churn all lose to fees and adverse
selection. The bot instead concentrates on young curves whose creator bought a small
amount (skin in the game, not a bundle), pyramids into runners as the real reserve
grows, trails winners wide, cuts losers at a hard stop, and throttles size to protect
the maximum-drawdown guardrail.

## Run

```sh
node main.ts
```

The bot reads harness messages (hello / batch / done) as JSON lines on stdin and
writes one reply line per batch on stdout. It is fully deterministic: no clock, no
environment, no randomness.

<sub>Entered on [make.fun](https://make.fun/?ref=72mse6nm&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
