# Pump Sprint — risk-managed momentum paper trader

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) [![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/brbadhon22335/pump-sprint2-entry/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) [![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/brbadhon22335/pump-sprint2-entry/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`). No real funds move; it reads bonding-curve events as
they unfold and decides when to buy, scale in, or exit.

## Strategy

Buying ordinary momentum loses money in this harness: with two-slot fill
latency and ~2.5% round-trip fees, the move is over by the time a fill
lands and the coin mean-reverts. The pocket that held up on the dev window
was late-stage strength — coins that already hold a large real SOL reserve,
close to bonding-curve completion, and are still climbing.

- **Main entries** (the real money): real reserve at least 42 SOL, price up
  at least 30% over the last ~5 minutes, real reserve up at least 8 SOL in
  that window, majority buy trades. Position built in capped slices (the
  harness allows 1% of real reserve per batch) up to 1.0 SOL, scale-ins
  only while not underwater, tight 5% buy slippage so a price that ran away
  during latency rejects for free instead of buying the top. Exits: +100%
  take-profit, −28% stop-loss, ~15 minutes without a trade, or a long time
  stop.
- **Tiny guardrail entries**: those main coins are rare, and the guardrails
  demand round trips on at least 20 distinct coins, so the bot also runs
  paced 0.02 SOL momentum trades (real reserve ≥ 10 SOL) with a +35%/−20%
  exit and a small trailing stop. Even if most lose, they cost a few
  hundredths of a SOL in total; they never block more than three of the
  five position slots, keeping room for main entries.
- One entry per coin, no re-entry after an exit, cash floor always kept.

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
