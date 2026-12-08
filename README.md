[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zhazha473/makefun-pump-fun-6h-bot-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/zhazha473/makefun-pump-fun-6h-bot-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Tidepool — Pump.fun 6H Paper Bot Sprint

Built for make.fun's [Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) bounty.

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). It trades 10 SOL of paper money
on a 6-hour replay of pump.fun bonding-curve events. No real funds, no
network, no randomness — two runs produce the same action log byte for byte.

## Strategy: buy the confirmed bounce, trail the winner

Most pump.fun coins bleed after their first push, so buying every dip keeps
catching knives. Tidepool only buys when three things are true at once:

1. **Deep dip** — the price sits at least 32% under its trailing top (best
   price of the last 100 prints).
2. **Confirmed bounce** — the price is at least 4% above the low printed
   since that top, so the fall has actually paused.
3. **Buyers in charge** — at least 70% of the last 10 prints are buys.

Each trade is 0.05 SOL, one round trip per coin, at most 120 round trips,
at most 5 open positions. Exits: once 3% in profit, a trailing stop 4%
under the best price since entry; a hard stop at −5%; a stale exit after
300 prints with no decision. New entries stop if marked equity ever falls
50% under its peak (the competition's own max-drawdown guardrail).

## Dev grade (local, `--driver process`, kit dev window)

- Net PnL **−0.024 SOL** (−0.24% on 10 SOL), 103 round trips over 103 coins,
  win rate 32%, max drawdown 2.5% — guardrails met (≥20 coins).
- Baselines on the same window for reference: equal-weight −0.019 SOL
  (5 coins, guardrails failed), pilot reversion −3.95 SOL, pilot momentum
  −9.61 SOL, pilot sniper −0.49 SOL. The dev window is a fresh 6-hour
  final window in the real run, so the dev score is a sanity check, not a
  forecast.

## Run

```sh
node main.ts   # the grader runs `node /bot/main.ts`; stdin is the harness stream
```

`main.ts` is the whole strategy (TypeScript, Node 22.18+ type stripping, no
dependencies). `vendor/makefun-bot.ts` is the kit's wire shim, vendored
unchanged.

## License

MIT — see `LICENSE`.
