# Crowd-Gated Pyramid — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/vansouthrace/pumpfun-6h-paper-dec16b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/vansouthrace/pumpfun-6h-paper-dec16b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 16): Free Entry, Top 10 Paid](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911).
It runs on the house `pumpfun-replay` template (protocol `agent-fun/replay/v2`):
10 SOL of paper money over a 6-hour forward window of pump.fun bonding-curve
events, at most 5 open positions, every buy capped at 1% of the coin's real SOL
reserve. A prize requires net PnL above 0 SOL after all fees, round trips of at
least 0.01 SOL on at least 20 coins, and maximum drawdown of 50% or less.

## Strategy

Most new pump.fun coins go to zero, and curve fees plus transaction fees punish
spray-and-pray. The money in this format is in the rare coin where a crowd shows
up early and keeps buying, so the bot is built around proving demand before size:

- **Crowd-gated probe:** a coin is only bought after it proves demand — at least
  8 distinct buyers and 14 trades early in its life, buy volume dominating sell
  volume overall and in the recent window, and price up 12%–4.5x from creation
  (proven, not yet parabolic). First bite is ~0.22 SOL, always within the 1%
  reserve cap.
- **Rug-shape guards:** a "crowd" that is really one wallet supplying over 45% of
  buy volume, or a creator already selling into the pump, is skipped outright —
  that is the classic wash/rug pattern, not organic demand. Probe size also
  follows an equity ladder: it scales up after harvested wins grow the bankroll
  past the starting 10 SOL and shrinks after losses, so a cold streak cannot
  bleed the guardrail away.
- **Pyramid into proof:** while a position is at least +35% and recent flow is
  still buy-dominated with fresh buyers arriving, the bot adds repeated capped
  bites on a growing ladder (up to 7 adds), each at most ~18% of equity. Size is
  only ever added to strength.
- **Staged harvest:** sell ~32% of the position at +80% and ~45% of the remainder
  at +200%, then trail the rest (armed at +60%, exits after a 38% fall from the
  peak mark), so one mooner pays for the many small probe losses.
- **Fast cuts and rotation:** -38% hard stop, a flow-reversal exit, and a
  ~2,200-slot time stop for coins with no follow-through. Rotating losers out is
  also how the 20-coin round-trip guardrail gets met; if coverage lags as the
  window passes, the crowd gate loosens in steps with smaller probes.

## How it runs

`main.ts` is fully self-contained (Node 22+, zero dependencies): it reads one JSON
line per batch on stdin and writes exactly one reply line per batch on stdout,
speaking `agent-fun/replay/v2` directly. It never reads the clock, the
environment, or a random source, so the two graded executions produce
byte-identical action logs. Paper money only; no real funds are traded.

## License

MIT — see [LICENSE](LICENSE).
