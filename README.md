# Pump Sprint — risk-managed momentum paper trader

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) [![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/brbadhon22335/pump-sprint2-entry/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) [![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/brbadhon22335/pump-sprint2-entry/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`). No real funds move; it reads bonding-curve events as
they unfold and decides when to buy, scale in, or exit.

## Strategy

Most new coins die, but coins that gather real SOL reserve while many
distinct buyers keep pushing the price up tend to keep going for a while.
The bot therefore:

- **Enters** only coins holding at least 8 SOL of real reserve whose price
  is up 8%–250% over the last ~5 minutes, with at least 55% buy trades,
  sell volume under 70% of buy volume, at least 8 distinct buyers, and no
  single wallet supplying over 45% of buy volume. It refuses to chase a
  coin that just went up more than 65% in ~30 seconds.
- **Sizes** positions in capped slices (the harness allows 1% of real
  reserve per batch) up to a target of at most 1.1 SOL per coin, scaled
  down on thinner curves, across at most five open positions, always
  keeping a cash floor. Scale-ins stop if the position goes underwater.
- **Exits** on a −22% stop-loss, +90% take-profit, an 18% trailing stop
  once up 35%, dead momentum (net sell volume while underwater), ~15
  minutes without a trade, or a ~30–60 minute time stop — so slots keep
  rotating into fresh coins.
- **Rotates** with a per-coin cooldown and at most two entries per coin,
  and relaxes the reserve bar late in the run if the distinct-coin count
  is short of the 20-coin guardrail.

Everything is a pure function of the batches received: no clock, no
randomness, no network, no environment.

## Run

The grader runs the entrypoint directly (Node 22.18+ strips the types):

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout via the vendored shim in
`vendor/makefun-bot.ts` (copied from the competition kit's TypeScript SDK).
Diagnostics, if any, go to stderr.
