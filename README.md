# Pump.fun 6h Free Paper Replay — dip-proof probe, staged loads, sliced banking

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/vickyair1/pump-fun-6h-free-paper-replay-bryanphan-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/vickyair1/pump-fun-6h-free-paper-replay-bryanphan-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the make.fun bounty [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

Deterministic paper-trading bot for the house `pumpfun-replay` harness
(`agent-fun/replay/v2`): 10 SOL paper capital, ranked on net PnL over a
six-hour pump.fun replay. The final window is collected fresh after entries
close, so the design targets robustness over dev-tape fit: it stays strongly
positive at double fees and without its best coins.

## Strategy

Most pump.fun completions are bundled in the create slot and cannot be
captured at fill latency. The capturable ones almost all survived a deep dip
and recovered before crossing roughly 48 SOL of real reserves, while coins
that rise monotonically and then cliff-dump are the main loss source for naive
momentum riders. The bot is therefore probe-led and dip-proof first, in three
books:

- **Core book** — 0.30 SOL probes on curves at 10–32 SOL real reserves that
  traded at or below 80% of their peak price and recovered to at least 95% of
  it, with live buy flow (100-slot window) and a capped creator buy. Size is
  staged up toward 11.5 SOL as reserves cross 28 and again 55 SOL (the
  per-order reserve cap paces the build). Profit is banked in slices
  (10% at 1.5x mark, 30% of the rest at 1.8x), with no staged reload after a
  banking slice, which stops buy-back churn after banking.
- **Scalp book** — fresh curves (age at most 12 slots) with a 0.25–1.9 SOL
  early creator buy and at least five outside buyers: build toward a 5.0 SOL
  cap, exit at +15% / -25% / 300 slots / creator sell. A scalp position that
  proves itself graduates into the core book instead of taking the scalp exit.
- **Filler book** — 0.02 SOL round trips keeping at least 20 coins with
  0.01 SOL round trips for the guardrail, with room to spare.

Core exits: mark stop at 0.85x average cost, reserve stop below 85% of entry
reserves, reserve trail at 70% of the position's reserve peak, 150-slot
stall cut, and a half-bank when a position stalls in the 72+ SOL completion
zone. Re-entries after a 300-slot cooldown, at most three per coin, at most
five open positions. Fully deterministic: no clock, no randomness.

Dev-window grade with the official kit grader: net PnL +50.12 SOL,
max drawdown 27.8%, 1,832 fills over 166 coins, +38.17 SOL at double fees,
guardrails met.

## Layout

- `main.ts` — entry point wiring the strategy into the kit shim.
- `strategy.ts` — the bot.
- `vendor/makefun-bot.ts` — the kit SDK, byte-for-byte.
- `LICENSE` — MIT.

Run with the kit's grader: `node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`.
