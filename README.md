# Launch Sniper — 6-Hour Solana Memecoin Paper-Trading Bot
[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/A156413/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/A156413/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Entry for make.fun's "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty ($2 in USDC).

A launch sniper for the pump.fun bonding-curve replay (`agent-fun/replay/v2`). It trades 10 SOL of paper money on a 6-hour replay of Solana memecoin data.

## Strategy

Most curves peak within ~100 slots of creation, so a coin's fate is largely decided in its first seconds. This bot is **in at creation, not chasing the pop**:

- **Watch every launch from its CreateEvent** and decide in the same batch its first trades land (age ≤ a few slots).
- **Rug filter** — buy only launches with real SOL in range, a creator buy in range, at most 2 distinct non-creator buyers yet (a launch bundled by many wallets is a dump in waiting), creator hasn't sold, little selling so far, and a small run-up from the create price.
- **Fast exits** — take profit at +15%, cut losers at −12%, never hold past a few dozen slots, and leave at once if the creator sells while holding. A partial take-profit at +10% banks half the position early.
- **Small probes** keep the run above the guardrail pace (20+ coins, 200+ fills) when the sniper signal goes quiet.

The harness caps each batch's buys per mint at 1% of real SOL, so entries on fresh curves are small; the strategy is sized and tuned for that (see `strategy.ts`, `DEFAULT_PARAMS`).

What did **not** work on the dev window (tried and measured, all losing): buying mature momentum curves, buying pullbacks after a run, entering on cumulative early inflow, and chasing the first big buy — by the time each signal fires, the price is already at the pop's peak and the 2-slot fill latency eats the rest. The launch sniper is the only family that came close to breakeven on the dev data, and its parameters were chosen from flat regions of the sweep, not a single best cell.

Deterministic: no clock, no randomness, no network — iteration only over insertion-ordered maps fed by the batch stream.

## Run it

```sh
node main.ts
```

`main.ts` is the entrypoint the grader runs (`node /bot/main.ts`); the strategy lives in `strategy.ts` and the SDK shim is the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte under `vendor/`.

## Files

- `main.ts` — entrypoint: runs the strategy through the replay SDK.
- `strategy.ts` — the launch-sniper strategy.
- `vendor/agentfun-bot.ts` — the kit's replay SDK shim (vendored byte for byte).
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vr99z7h1&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
