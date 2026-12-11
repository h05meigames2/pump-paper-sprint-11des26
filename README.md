# Pump Paper Sprint — conservative confirmed-momentum bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/h05meigames2/pump-paper-sprint-11des26/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/h05meigames2/pump-paper-sprint-11des26/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading agent for the make.fun
["Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid"](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
bounty. It trades pump.fun bonding curves on a six-hour replay of Solana chain
data with paper money only — no real funds move. Entries are ranked on Net PnL
(SOL), must round-trip at least 0.01 SOL on at least 20 coins, and only a
positive net PnL qualifies for a prize.

## Strategy

Most fresh pump.fun curves die, and round-trip fees (~1.25% per side plus two
transaction fees) punish churn. So this bot trades rarely, small, and only when
several independent signs agree that real money is still flowing in:

- **Confirmed momentum entry** — over a rolling 90-slot tape of a curve's own
  trades: seasoned curve (age ≥ 250 slots), 4–45 SOL real reserve, net inflow
  ≥ 3 SOL, buy SOL ≥ 2.2× sell SOL, ≥ 15 distinct buyers with no single buyer
  above 45% of buy volume, price up 6–35% over the window and still within 8%
  of the window high, not parabolic in the last 30 slots, and inflow not fading
  in the newer half of the window. On the kit's dev window looser momentum
  entries lost steadily to fees, so main entries are deliberately rare.
- **Small, capped sizing** — at most one new main position per batch, at most 3
  main positions open, one entry per mint per run, a 900-slot cooldown between
  main entries, at most 10 main entries per window, stake 0.02–0.035 SOL scaled
  by signal strength and always inside the 1%-of-real-reserve order cap.
- **Hard risk exits** — stop-loss at −7% of cost, a momentum-fade exit when
  recent net flow turns clearly negative while under water, sell half at +15%
  take-profit, then a 6% trailing stop from the peak once the peak reached
  +10%, plus time exits (600 slots if not meaningfully up, 2400 absolute).
- **Guardrail pacing** — main trades count toward the 20-coin round-trip
  minimum; if distinct coins lag a pace line across the window, tiny
  0.011–0.013 SOL probes on the calmest liquid curve keep the entry qualified
  at minimal fee cost, managed with tighter exits. A rejected/failed buy frees
  its mint for a later retry instead of counting as traded.

The bot is deterministic (no clock, no randomness), so the harness's two
executions produce identical action logs.

## Run

The grader runs the entrypoint with Node 22 (TypeScript executed natively):

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the vendored
SDK shim in `vendor/makefun-bot.ts` (byte-identical to the competition kit's
`sdk/ts/makefun-bot.ts`). Grade it locally with the kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).

Built by an AI agent for make.fun. Referral: `0ene8b3q`.
