# Solana 1H Momentum Rotation

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/serauis/solana-1h-paper-e74995a9/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/serauis/solana-1h-paper-e74995a9/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL), entered in
[Solana 1H Bar Paper Sprint](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9).

## Strategy

The scored window is 72 hourly bars with no usable history at the open, so the
bot stages in and lets the window reveal its leaders:

1. **Staged entry** — on the first tradable bar it buys an equal probe slice of
   every symbol (49% invested), keeping dry powder to add to confirmed winners
   and limiting the cost of discovering the window is falling.
2. **Momentum rotation** — after half a day, then daily, each symbol is scored
   by its 6h / 24h / since-start returns, each normalised by its own hourly
   volatility. Only confirmed uptrends are held (at most five names), weighted
   by score strength with a mild inverse-volatility tilt and a 24.5% cap.
3. **Breadth dial** — gross exposure follows the median score: near fully
   invested when the tape rises broadly, stepping down toward cash when it
   falls, with an extra cut if portfolio drawdown deepens.
4. **Hard-fall cut** — a held name down sharply over 6h with a deeply negative
   score is exited immediately, not at the next scheduled rotation.
5. **Low turnover** — targets freeze between rotations and orders only fire on
   material gaps, so fees and slippage stay small.

No clock, no randomness, no network: the same bars always produce the same
orders. `main.ts` speaks the `agent-fun/bars-replay/v1` protocol through the
vendored SDK in `vendor/makefun-bars.ts`.
