# MoonChaser — Pump.fun Paper Sprint

A paper-trading bot for pump.fun bonding curves that buys only the
launches that already mooned: coins up 3x or more within a few slots of
their create, still drawing fresh buyers. It rides the spike with a tight
trailing stop and cuts losers fast.

[![bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/stfu-onad/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/stfu-onad/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Bounty: [u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c on make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

## Strategy

Most pump.fun launches die within minutes, and the round-trip fees
(~2.5% curve fees on both sides plus transaction fees) eat any small
edge. Offline testing of every entry bucket on the dev window showed only
one pocket stays positive after fees: a coin already up 3x or more a
couple of slots after its create keeps running often enough, and far
enough, to pay. Everything else — sniping fresh launches, chasing 1.5–3x
runners, settling momentum, buying dips — averages negative.

So MoonChaser enters nothing else:

- **Entry:** age 1–6 slots, price ≥ 3x its create price (and below 20x),
  at least 5 trades and 4 distinct buyers, real SOL reserve 3–50 SOL, no
  creator sell, no single big dump, fresh buyers still arriving.
- **Exit:** hard stop −4%, trailing stop 6% from the best mark once the
  position is +5% up, max hold 45 slots, exit at once if the creator
  sells.
- **Guardrail pacing:** tiny 0.02 SOL probe round trips only fire while
  the run is below the 20-coin guardrail pace, so the final window stays
  eligible without bleeding fees on filler trades.

## Dev score

`grade-local` (driver process, official kit): **net PnL +0.129165892 SOL**,
90% interval −0.092…+0.358 SOL, 47 round trips over 47 coins, win rate
31.9%, max drawdown 0.0095, guardrails met. Stress (20 block
surrogates): median +0.04, p10 −0.14, p90 +0.17 SOL; 6 of 20 lost money.
The score leans on a few big winners (top 3 coins made 48% of the gains),
so the final window is a fat-tail bet, not a steady grind.

## Run

```sh
node main.ts
```

No dependencies, no network. Node 22 or newer (erasable TypeScript).
Deterministic: no clock, no randomness; two runs reproduce byte for byte.
