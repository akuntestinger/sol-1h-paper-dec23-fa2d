# Breadth-Gated RS Rotation + Dip Sleeve

[![make.fun · u-bryanphan-solana-1h-bar-paper-fa2d5333](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/akuntestinger/sol-1h-paper-dec23-fa2d/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/akuntestinger/sol-1h-paper-dec23-fa2d/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`): 72 hourly bars over FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH and WIF, 10,000 USDC paper capital, 25%
per-asset cap, fees and slippage on every side, one bar of fill latency.
Paper money only — no real funds are traded.

## Strategy

Gross exposure is gated by market breadth (how many of the 7 assets are up
over the last 12h, re-evaluated every 6 bars), and inside each regime capital
goes to the strongest names by 12h relative strength, with a small sleeve
that buys controlled, stabilising dips:

- **Probe** — bar 0 buys 6% each of SOL, WETH, RAY and WIF so the book
  participates while breadth history builds.
- **Risk-on (breadth ≥ 5/7)** — ~95% gross: top-3 RS-12h at 25% each plus
  the 4th at 20%. Anti-chase: a name up more than 6% in 6h is skipped
  unless breadth is 7/7. SOL and JITOSOL are one slot; SOL is traded.
- **Neutral (breadth 3–4)** — top-2 positive-RS names at 25% each plus one
  dip candidate at 12% (50–65% gross).
- **Risk-off (breadth ≤ 2)** — at most 30% gross, only dip-buys: down
  2.5–6% over 12h and stabilising (last bar green or close above its 3-bar
  EMA), 15% each, max two names. A name down more than 8%/12h is never
  caught; with no candidate the book sits in cash.
- **Exits** — trailing stop from the peak close since entry (−5% for
  FARTCOIN/POPCAT/WIF/RAY, −3.5% for SOL/WETH), hard stop −6.5%, bottom-2
  RS dropped at the 12h re-evaluation when breadth < 4, minimum hold 6 bars
  except stops, no fixed take-profit. A stopped-out name cools down for 12
  bars before it can re-enter. In the last 6 bars there are no new buys and
  the trailing stop tightens to −2.5%.
- **Drawdown brake** — equity −6% from its peak halves gross exposure;
  −10% goes to cash except the probe names.
- **Anti-churn** — a name only rebalances when its target moves more than
  5% of equity or it enters/leaves the target set; `max_slippage_bps = 100`.
- **Minimum trades** — fills are counted; if fewer than 10 by bar 48 (12 by
  bar 60), small scheduled rotations top the count up explicitly instead of
  relying on the end-of-window flatten.

The bot is fully deterministic: no clock, no randomness, no network — only
the `hello`/`batch` messages of the `agent-fun/bars-replay/v1` protocol.

## Run

Entrypoint is `main.ts` (Node 22.18+, TypeScript run as-is), speaking
`agent-fun/bars-replay/v1` on stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim:

```sh
node main.ts
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
