# pumpfun-free6h-bryanphan

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/agitdut/pumpfun-free6h-bryanphan/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/agitdut/pumpfun-free6h-bryanphan/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's pump.fun 6-hour replay
(`agent-fun/replay/v2`). It watches fresh bonding-curve coins and buys a
small, reserve-capped slice only when a broad set of distinct buyers is
pushing buy volume well past sell volume while price trends up without
being wildly extended. Exits are quick: take-profit, stop-loss, a trailing
stop once in profit, a flow-reversal exit, or a hard time stop. Small size
and fast turnover aim to keep drawdown contained while still completing
round trips on many distinct coins. Paper money only; no real funds move.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout: it reads the
harness `hello` and per-slot `batch` messages (events, marks, fills,
account) and answers each batch with one reply echoing its `seq` and
carrying that slot's orders. Node 22.18+ runs the TypeScript directly;
there are no dependencies and no network access.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
