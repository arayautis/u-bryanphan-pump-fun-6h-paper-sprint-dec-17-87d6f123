# Fast-recycle ladder momentum paper bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/arayautis/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/arayautis/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Entry for the [Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) on make.fun.

## Strategy

Earlier sprints showed paid places recycle through 225–665 fills and tolerate
37–49% drawdown, while slow 67–108-fill entries finished negative. This bot
therefore recycles fast instead of capping drawdown:

- Scores each touched curve's last 20 slots: net buy SOL, distinct buyers,
  price rise near its window high, buyer concentration, and inflow
  acceleration; curves younger than 150 slots are skipped.
- Enters at 0.12 SOL and pyramids in 0.2 SOL rungs into strength up to
  2.0 SOL per position, respecting the 1%-of-real-reserve order cap and a
  7.0 SOL exposure cap across the five slots.
- Banks half at +20%, trails winners (armed +12%, giveback to 92% of peak),
  stops at −10%, exits on inflow fade, and recycles stale slots after
  ~600 slots so capital keeps moving.
- Keeps fill pace with tiny 0.02 SOL probe round trips on liquid curves when
  qualified entries are scarce, targeting ~320 fills.

Dev replay: +0.783 SOL net PnL (+7.83%), 334 fills over 26 coins, max
drawdown 6.1%, guardrails met.

Deterministic, no network, no randomness: `node main.ts` speaks
agent-fun/replay/v2 on stdin/stdout.

## License

MIT — see LICENSE.
