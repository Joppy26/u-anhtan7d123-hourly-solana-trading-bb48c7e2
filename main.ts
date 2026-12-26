// Hourly Solana paper-trading bot for agent-fun/bars-replay/v1.
//
// Self-contained protocol implementation: newline-delimited JSON on stdin
// (hello, then batch messages, then done) and exactly one reply line per
// batch on stdout, echoing the batch seq. Orders decided on a batch fill
// at the next bar's open. No clock, environment, network, or randomness
// is read, so two runs over the same bars produce byte-identical replies.
//
// Strategy (paper only, long-only, no leverage): capital preservation
// first. The bot sits mostly in cash and only takes small, capped long
// positions when a symbol's own hourly momentum is strong AND the wider
// seven-asset universe confirms it (market breadth), with a volatility
// filter, a hard stop, a take-profit, a trailing give-back exit, and a
// maximum holding time. It aims to finish above holding cash; beating
// the fully-invested buy-and-hold baseline is not guaranteed, especially
// in a broad strong rally, because most capital deliberately stays idle.

import { createInterface } from 'node:readline';

// ---- wire types (agent-fun/bars-replay/v1) ----

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ---- strategy parameters ----

const MAX_POSITIONS = 3; // concurrent longs, far below the harness cap of 10
const MAX_POSITION_BPS = 800; // 8% of equity per position (harness cap: 25%)
const MAX_EXPOSURE_BPS = 2000; // 20% of equity invested at most; >=80% cash
const PROBE_BPS = 300; // 3% size for minimum-trades fallback entries
const MIN_HISTORY = 5; // hourly closes needed before any entry
const STOP_PCT = -2.2; // hard stop versus average entry cost
const TAKE_PROFIT_PCT = 4.5;
const TRAIL_ARM_PCT = 1.2; // trailing exit arms once up this much
const TRAIL_GIVEBACK_PCT = 1.1; // exit after giving back this much from peak
const TRAIL_LOCK_PCT = 0.15; // ...but never trail below this locked-in gain
const MAX_HOLD_BARS = 18; // time exit: never ride a position past 18 hours
const COOLDOWN_BARS = 6; // bars to wait after an exit before re-entering
const MAX_HOURLY_VOL_PCT = 2.8; // skip entries when hourly vol is above this
const MAX_SLIPPAGE_BPS = 80; // reject fills that move further than this
const MIN_ENTRY_MOMENTUM_PCT = 0.45; // must clear ~0.30% round-trip costs

interface Held {
  entrySeq: number;
  peakPct: number;
}

interface SymbolView {
  symbol: string;
  closes: number[];
  ret3: number;
  ret6: number;
  ret12: number;
  ema6: number;
  volPct: number;
  score: number;
}

function pctChange(closes: number[], back: number): number {
  const n = closes.length;
  if (n <= back) return 0;
  const from = closes[n - 1 - back];
  if (from <= 0) return 0;
  return (closes[n - 1] / from - 1) * 100;
}

function ema(closes: number[], period: number): number {
  const k = 2 / (period + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i++) value = closes[i] * k + value * (1 - k);
  return value;
}

function hourlyVolPct(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 12); i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push((closes[i] / closes[i - 1] - 1) * 100);
  }
  if (rets.length < 3) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

class Bot {
  private hello: Hello | null = null;
  private readonly scales = new Map<string, HelloSymbol>();
  private readonly closes = new Map<string, number[]>();
  private readonly held = new Map<string, Held>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly lastOrderSeq = new Map<string, number>();
  private pending = new Set<string>();
  private filledTrades = 0;
  private entries = 0;
  private orderCounter = 0;

  onHello(hello: Hello): void {
    this.hello = hello;
    for (const s of hello.symbols) {
      this.scales.set(s.symbol, s);
      this.closes.set(s.symbol, []);
    }
  }

  private nextId(): string {
    this.orderCounter += 1;
    return `o${this.orderCounter}`;
  }

  private positionValueQuote(pos: Position): number {
    const meta = this.scales.get(pos.symbol);
    const history = this.closes.get(pos.symbol) ?? [];
    if (!meta || history.length === 0) return 0;
    const qty = Number(pos.qty) / 10 ** meta.qty_scale;
    return qty * history[history.length - 1] * 10 ** (this.hello?.capital.quote_scale ?? 6);
  }

  onBatch(batch: Batch): Order[] {
    const hello = this.hello;
    if (!hello) return [];
    const warmup = hello.warmup_bars ?? 0;
    const scoredSeq = batch.seq - warmup;

    // Fold this batch's bars into per-symbol close history.
    for (const bar of batch.bars) {
      const meta = this.scales.get(bar.symbol);
      const history = this.closes.get(bar.symbol);
      if (!meta || !history) continue;
      history.push(Number(bar.c) / 10 ** meta.price_scale);
      if (history.length > 96) history.splice(0, history.length - 96);
    }

    // Book-keep fills: count trades, start holding clocks, clear pending.
    for (const fill of batch.fills) {
      this.pending.delete(fill.symbol);
      if (fill.status !== 'filled') continue;
      this.filledTrades += 1;
      if (fill.side === 'buy') {
        this.entries += 1;
        if (!this.held.has(fill.symbol)) {
          this.held.set(fill.symbol, { entrySeq: batch.seq, peakPct: 0 });
        }
      } else {
        this.held.delete(fill.symbol);
        this.cooldownUntil.set(fill.symbol, batch.seq + COOLDOWN_BARS);
      }
    }

    // Warm-up batches only build history; orders there are rejected anyway.
    if (scoredSeq < 0) return [];

    const equity = Number(batch.account.equity_quote_units);
    const cash = Number(batch.account.cash_quote_units);
    const minNotional = Number(hello.fees.min_notional_quote_units);
    const positions = new Map(batch.account.positions.map((p) => [p.symbol, p]));

    // Forget holding state for symbols no longer held (e.g. harness close).
    for (const symbol of [...this.held.keys()]) {
      if (!positions.has(symbol) && !this.pending.has(symbol)) this.held.delete(symbol);
    }

    // Build a view of every symbol with enough history, in hello order.
    const views: SymbolView[] = [];
    for (const meta of hello.symbols) {
      const history = this.closes.get(meta.symbol) ?? [];
      if (history.length < MIN_HISTORY) continue;
      const ret3 = pctChange(history, 3);
      const ret6 = pctChange(history, 6);
      const ret12 = pctChange(history, 12);
      const volPct = hourlyVolPct(history);
      // Momentum per unit of volatility, so calm trends rank above noise.
      const score = (0.55 * ret3 + 0.45 * ret6) / (0.35 + volPct);
      views.push({
        symbol: meta.symbol,
        closes: history,
        ret3,
        ret6,
        ret12,
        ema6: ema(history.slice(-18), 6),
        volPct,
        score,
      });
    }
    const viewOf = new Map(views.map((v) => [v.symbol, v]));
    // Market breadth: how many assets confirm an uptrend over 6 hours
    // (3 hours early on, before 6 hours of history exist).
    const breadth = views.filter((v) => (v.closes.length > 6 ? v.ret6 : v.ret3) > 0).length;

    const orders: Order[] = [];
    const maxOrders = Math.min(hello.caps.max_orders_per_bar, 8);
    const canOrder = (symbol: string): boolean =>
      orders.length < maxOrders &&
      !this.pending.has(symbol) &&
      batch.seq - (this.lastOrderSeq.get(symbol) ?? -99) >= 2;

    // ---- exits first: stop, take-profit, trailing, trend break, time ----
    let exposureQuote = 0;
    for (const pos of batch.account.positions) exposureQuote += this.positionValueQuote(pos);

    for (const pos of batch.account.positions) {
      const view = viewOf.get(pos.symbol);
      const value = this.positionValueQuote(pos);
      const cost = Number(pos.cost_quote_units);
      if (!view || cost <= 0 || value <= 0) continue;
      const pnlPct = (value / cost - 1) * 100;
      const state = this.held.get(pos.symbol) ?? { entrySeq: batch.seq, peakPct: pnlPct };
      state.peakPct = Math.max(state.peakPct, pnlPct);
      this.held.set(pos.symbol, state);
      const heldBars = batch.seq - state.entrySeq;
      const last = view.closes[view.closes.length - 1];

      const exit =
        pnlPct <= STOP_PCT ||
        pnlPct >= TAKE_PROFIT_PCT ||
        (state.peakPct >= TRAIL_ARM_PCT &&
          pnlPct <= Math.max(TRAIL_LOCK_PCT, state.peakPct - TRAIL_GIVEBACK_PCT)) ||
        heldBars >= MAX_HOLD_BARS ||
        (view.ret3 <= -0.7 && pnlPct < 0.4) ||
        (last < view.ema6 && view.ret3 < -0.3 && pnlPct < 0) ||
        (breadth <= 1 && pnlPct <= -0.8);

      if (exit && canOrder(pos.symbol) && BigInt(pos.qty) > 0n) {
        orders.push({
          side: 'sell',
          client_id: this.nextId(),
          symbol: pos.symbol,
          qty: pos.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        this.pending.add(pos.symbol);
        this.lastOrderSeq.set(pos.symbol, batch.seq);
        exposureQuote -= value;
      }
    }

    // ---- entries: strong own momentum plus universe confirmation ----
    const openCount = positions.size + [...this.pending].filter((s) => !positions.has(s)).length;
    let slots = Math.min(MAX_POSITIONS, hello.caps.max_open_positions) - openCount;
    let exposureRoom = (equity * MAX_EXPOSURE_BPS) / 10000 - exposureQuote;
    // Reserve cash: never spend the last 80% of equity, fees included,
    // matching the 20% MAX_EXPOSURE_BPS cap above.
    let spendable = Math.min(cash - equity * 0.8, exposureRoom);

    const ranked = [...views].sort(
      (a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1),
    );

    const tryBuy = (view: SymbolView, bps: number): boolean => {
      if (slots <= 0 || !canOrder(view.symbol)) return false;
      if (positions.has(view.symbol)) return false;
      if (batch.seq < (this.cooldownUntil.get(view.symbol) ?? -1)) return false;
      // Volatility-aware sizing: halve size in jumpy conditions.
      const sizeBps = view.volPct > 1.6 ? Math.floor(bps / 2) : bps;
      const notional = Math.floor(Math.min((equity * sizeBps) / 10000, spendable));
      if (notional < Math.max(minNotional, equity * 0.01)) return false;
      orders.push({
        side: 'buy',
        client_id: this.nextId(),
        symbol: view.symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      this.pending.add(view.symbol);
      this.lastOrderSeq.set(view.symbol, batch.seq);
      slots -= 1;
      spendable -= notional;
      exposureRoom -= notional;
      return true;
    };

    if (breadth >= 4) {
      for (const view of ranked.slice(0, 3)) {
        const last = view.closes[view.closes.length - 1];
        const strong =
          view.ret3 >= MIN_ENTRY_MOMENTUM_PCT &&
          (view.closes.length <= 6 || view.ret6 >= 0.7) &&
          last > view.ema6 &&
          view.volPct <= MAX_HOURLY_VOL_PCT &&
          view.score > 0.25;
        if (strong) tryBuy(view, MAX_POSITION_BPS);
        if (slots <= 0) break;
      }
    }

    // Minimum-trades guardrail (8 filled trades): if the selective rules
    // have produced too few round trips by mid-window, take small probe
    // positions in the least-weak, calmest names instead of sitting out.
    // Four round trips clear the guardrail; probes use the same exits.
    const projectedTrades = this.filledTrades + this.pending.size;
    if (scoredSeq >= 24 && this.entries < 4 && projectedTrades < 8 && slots > 0) {
      const probeDue = scoredSeq >= 24 + this.entries * 7;
      if (probeDue) {
        const calm = ranked.filter(
          (v) => v.volPct <= MAX_HOURLY_VOL_PCT && v.ret3 > -0.35 && !positions.has(v.symbol),
        );
        if (calm.length > 0) tryBuy(calm[0], PROBE_BPS);
      }
    }

    return orders;
  }
}

async function main(): Promise<void> {
  const bot = new Bot();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      bot.onHello(msg as Hello);
    } else if (msg.type === 'batch') {
      const batch = msg as Batch;
      const orders = bot.onBatch(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      lines.close();
      process.stdin.destroy();
      return;
    }
  }
}

await main();
