# STRATEGY.md — BTC Ledger bot

## Goal
Maximise `final BTC x (1 - worst drawdown)` over 288 fifteen-minute candles
(ETH, SOL, RAY quoted in BTC), starting from 1 BTC, with a 0.3% fee per trade
and fills one candle late.

## Why this shape
- The score punishes drawdown as hard as it rewards gains, and every trade
  costs 0.3% plus a one-candle fill lag. The kit's momentum baseline proves
  the point: 440 trades and 0.23 BTC of fees turned a +9% altcoin uptrend into
  a 0.62 BTC practice score. So this bot trades rarely and only with a slow,
  confirmed trend.
- The practice window (2026-12-01–2026-12-04) was a broad altcoin uptrend
  versus BTC (ETH +9.5%, SOL +7.1%, RAY +9.9%, worst single-asset drawdowns
  1.8–4.7%). A bot that buys the trend early and holds through noise should
  keep most of that move; a bot that churns gives it back in fees.

## Rules (see `main.ts`)
1. **Trend entry.** Per asset, buy when the 6h EMA is above the 12h EMA *and*
   the close is above its 24h average, after a 36-candle warmup, with a
   12h-momentum confirmation: normally the fast EMA must beat the slow one by
   0.5% with +0.5% momentum; a strong +2% 12h move also qualifies with any
   fast-above-slow. Target weight 34% of total holdings per asset (roughly
   equal thirds, leaving cash headroom so the three buys in one step never
   over-commit).
2. **Trend exit.** Sell the whole position when the 6h EMA falls 0.5% below
   the 12h EMA, or when the close drops 6% below its 12h trailing high.
   A 4h no-rebuy cooldown follows each sale, so a stop-out is not bought
   straight back.
3. **Drawdown brake.** Track total holdings against their peak; if equity
   falls 3% from peak, exit every held position and take no new buys for 12h.
4. **Own ledger.** The bot never sees its balance — it tracks balance,
   positions and pending orders itself, sizes buys as a percent of total
   holdings, and never spends cash already committed to a pending buy.
5. **Determinism.** Every decision is a pure function of the candles seen so
   far. No randomness, no clock, no network, no files. Two runs on the same
   candles give the same answers on every line.

## What it does not do
- No leverage, no shorting (the protocol has none), no prediction of the
  final window — the same slow-trend rules run on whatever the final three
  days bring. In a downtrend versus BTC it stays in cash, which is the
  correct way to protect the score's drawdown term.
