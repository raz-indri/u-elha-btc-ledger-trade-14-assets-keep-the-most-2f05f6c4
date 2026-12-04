// BTC Ledger bot — slow trend-following with drawdown control.
//
// Reads one BTC-quoted 15-minute candle per line (ETH, SOL, RAY) and answers
// exactly one JSON decision per line. Fully deterministic: every decision is a
// pure function of the candles seen so far. No randomness, no clock, no I/O
// besides stdin/stdout.
//
// Idea: the score is final BTC x (1 - worst drawdown), and every trade costs
// 0.3% and fills one candle late, so the bot trades rarely and only with the
// trend: it buys an asset when its fast trend is above its slow trend and the
// price sits above its long average, holds through noise, and exits in full
// when the trend turns down or the price falls a set percent off its recent
// high. A strong 12h move (+2%) can also trigger entry while the slow trend
// is still catching up. A portfolio-level drawdown brake exits everything if
// total holdings fall 3% from their peak, with a cooldown before re-entering.
//
// The bot keeps its own ledger (BTC balance, positions, pending orders) so it
// can size buys as a percent of total holdings and never over-spend cash that
// is already committed to a buy waiting to fill.

import * as readline from "node:readline";

const PBTC = 1e12; // pBTC per BTC; qty is counted in 1e-12 units of the asset
const FEE = 0.997; // 0.3% fee per fill
const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

// --- tunables -------------------------------------------------------------
const FAST_SPAN = 24; // 6h EMA
const SLOW_SPAN = 48; // 12h EMA
const LONG_WINDOW = 96; // 24h simple average for the long trend
const TRAIL_WINDOW = 48; // 12h window for the trailing high
const TRAIL_STOP = 0.06; // exit when close falls 6% below trailing high
const TARGET_WEIGHT = 34; // target percent of total holdings per asset
const MIN_CLOSES = 36; // warmup before any buy
const DD_BRAKE = 0.03; // exit all when equity falls 3% from its peak
const DD_COOLDOWN = 48; // steps (12h) with no new buys after a brake
const ENTRY_GAP = 0.005; // fast EMA must beat slow EMA by 0.5% to enter
const EXIT_GAP = 0.005; // fast EMA must trail slow EMA by 0.5% to exit
const MOM_WINDOW = 48; // 12h momentum confirmation window
const MOM_MIN = 0.005; // entry needs +0.5% over the momentum window
const MOM_STRONG = 0.02; // ...or +2% over the window with any fast>slow
const SELL_COOLDOWN = 16; // steps (4h) with no rebuy after selling an asset
// --------------------------------------------------------------------------

interface AssetState {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  lastClose: number;
  qty: number; // position, in 1e-12 units
  pendingBuySpend: number; // pBTC committed to a buy waiting to fill
  pendingSellQty: number; // units committed to a sell waiting to fill
  sellCooldownUntilStep: number; // no rebuy before this step
}

const state = new Map<Asset, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    lastClose: 0,
    qty: 0,
    pendingBuySpend: 0,
    pendingSellQty: 0,
    sellCooldownUntilStep: -1,
  });
}

let balance = PBTC; // pBTC of BTC held
let step = -1;
let lastT = -1;
let peakEquity = PBTC;
let ddLockUntilStep = -1;

function totalHoldings(): number {
  let e = balance;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    if (s.qty > 0 && s.lastClose > 0) e += (s.qty * s.lastClose) / PBTC;
  }
  return e;
}

function positionValue(a: Asset): number {
  const s = state.get(a)!;
  return s.qty > 0 && s.lastClose > 0 ? (s.qty * s.lastClose) / PBTC : 0;
}

function trailingHigh(a: Asset): number {
  const s = state.get(a)!;
  const w = s.closes.slice(-TRAIL_WINDOW);
  let m = 0;
  for (const c of w) if (c > m) m = c;
  return m;
}

function longAverage(a: Asset): number {
  const s = state.get(a)!;
  const w = s.closes.slice(-LONG_WINDOW);
  let sum = 0;
  for (const c of w) sum += c;
  return sum / w.length;
}

function decide(a: Asset, open: number, close: number): string {
  const s = state.get(a)!;

  // 1. Apply this asset's pending orders at this candle's open (fills happen
  //    before the step's first line, at the next candle's open).
  if (s.pendingBuySpend > 0) {
    const spend = s.pendingBuySpend;
    const qty = Math.floor(((spend * FEE) * PBTC) / open);
    if (qty > 0) {
      balance -= spend;
      s.qty += qty;
    }
    s.pendingBuySpend = 0;
  }
  if (s.pendingSellQty > 0) {
    const qty = s.pendingSellQty;
    const gross = (qty * open) / PBTC;
    balance += Math.floor(gross * FEE);
    s.qty -= qty;
    s.pendingSellQty = 0;
  }

  // 2. Update trend state with this candle's close.
  s.closes.push(close);
  s.lastClose = close;
  const alphaF = 2 / (FAST_SPAN + 1);
  const alphaS = 2 / (SLOW_SPAN + 1);
  if (s.closes.length === 1) {
    s.emaFast = close;
    s.emaSlow = close;
  } else {
    s.emaFast += alphaF * (close - s.emaFast);
    s.emaSlow += alphaS * (close - s.emaSlow);
  }

  // 3. Portfolio drawdown brake.
  const equity = totalHoldings();
  if (equity > peakEquity) peakEquity = equity;
  const braking = equity < peakEquity * (1 - DD_BRAKE);

  const holding = positionValue(a) > 0 || s.pendingBuySpend > 0;
  const momentum =
    s.closes.length > MOM_WINDOW
      ? close / s.closes[s.closes.length - 1 - MOM_WINDOW] - 1
      : 0;
  const uptrend =
    s.closes.length >= MIN_CLOSES &&
    close > longAverage(a) &&
    ((s.emaFast > s.emaSlow * (1 + ENTRY_GAP) && momentum > MOM_MIN) ||
      (s.emaFast > s.emaSlow && momentum > MOM_STRONG));
  const downtrend =
    s.emaFast < s.emaSlow * (1 - EXIT_GAP) ||
    close < trailingHigh(a) * (1 - TRAIL_STOP);

  // Exit: brake, trend reversal, or trailing stop — sell the whole position.
  if (holding && s.qty > 0 && s.pendingSellQty === 0 && (braking || downtrend)) {
    if (braking) ddLockUntilStep = step + DD_COOLDOWN;
    s.sellCooldownUntilStep = step + SELL_COOLDOWN;
    s.pendingSellQty = s.qty;
    return JSON.stringify({ action: "sell", pct: 100 });
  }

  // Enter: uptrend, nothing held, no brake, cooldowns over, cash available.
  if (
    !holding &&
    uptrend &&
    step >= ddLockUntilStep &&
    step >= s.sellCooldownUntilStep
  ) {
    const e = totalHoldings();
    let committed = 0;
    for (const x of ASSETS) committed += state.get(x)!.pendingBuySpend;
    const available = balance - committed;
    const maxPct = Math.floor((available / e) * 100);
    const pct = Math.min(TARGET_WEIGHT, maxPct);
    if (pct >= 20) {
      s.pendingBuySpend = Math.floor((e * pct) / 100);
      return JSON.stringify({ action: "buy", pct });
    }
  }

  return JSON.stringify({ action: "hold" });
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  let out = '{"action":"hold"}';
  try {
    const msg = JSON.parse(line) as {
      asset?: string;
      t?: number;
      open?: string;
      close?: string;
    };
    if (
      typeof msg.asset === "string" &&
      (ASSETS as readonly string[]).includes(msg.asset) &&
      typeof msg.t === "number" &&
      typeof msg.open === "string" &&
      typeof msg.close === "string"
    ) {
      if (msg.t !== lastT) {
        lastT = msg.t;
        step += 1;
      }
      const open = Number(msg.open);
      const close = Number(msg.close);
      if (Number.isFinite(open) && open > 0 && Number.isFinite(close) && close > 0) {
        out = decide(msg.asset as Asset, open, close);
      }
    }
  } catch {
    // Any unparsable line: answer hold (never crash, never write extra output).
  }
  process.stdout.write(out + "\n");
});
