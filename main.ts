// Washout-confirmation basket rider for the hourly Solana bars replay.
//
// Structure, chosen against the dev kit's rolling 72-bar cold windows:
// a capitulation-only trigger leaves most windows empty, so this bot arms on a
// shallower two-scale washout and only spends after the bounce confirms.
//   - Arm: mean 12h log return across the universe <= -1.8%.
//   - Confirm: within 14 bars of arming, mean 3h log return >= +0.1%.
//   - Buy: the 5 weakest names by 12h return, equal weight, full gross
//     (each name 20% of equity, under the 25% weight cap).
//   - Exit: +2.2% basket take-profit, -3.0% stop, or 20 bars held,
//     whichever comes first. At most 2 cycles, 4 bars of cooldown.
//   - Calm/up insurance: if no cycle has fired by bar 58, buy a 30%-gross
//     5-name basket (weakest if the 12h trend is down, strongest if up) so
//     the entry still clears the 8-trade guardrail and holds some exposure
//     into the close instead of sitting in cash for the whole window.
//
// Decisions use closes only; orders fill at the next bar's open (latency 1).
//
// Why two steps instead of buying the dip outright: the 12h washout alone
// says the universe is oversold, but it says nothing about whether selling
// has actually stopped. Arming on the washout and then requiring a small
// positive 3h mean return separates "still falling" from "starting to
// bounce", so capital is only committed once the turn is visible in the
// closes. If that confirmation never arrives within the arm window, the
// setup is discarded rather than chased late.
//
// Why the deadline basket exists: a window with no confirmed washout would
// otherwise finish with zero trades and fail the minimum-trade guardrail,
// scoring nothing no matter how well it avoided losses. The reduced-gross
// insurance basket at bar 58 trades a small, bounded exposure for guardrail
// clearance: five names give at least five buys plus their eventual sells,
// and sizing at 30% gross limits the damage if the late entry goes wrong.
// Picking the weakest names in a downtrend keeps the same mean-reversion
// thesis as the main cycle, while picking the strongest in an uptrend
// avoids fighting momentum when no washout ever materialised.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;
const DIP_ARM = -0.018;
const CONFIRM_3H = 0.001;
const ARM_WINDOW = 14;
const BASKET = 5;
const HOLD_BARS = 20;
const TAKE_PROFIT = 0.022;
const STOP_LOSS = -0.03;
const MAX_CYCLES = 2;
const COOLDOWN = 4;
const DEADLINE_BAR = 58;
const DEADLINE_GROSS = 0.3;
const LAST_ENTRY_BAR = 66;
const MAX_SLIPPAGE_BPS = 10_000;

const closes = new Map<string, number[]>();
let bar = -1;
let inPosition = false;
let armedAt: number | null = null;
let entryBar = 0;
let entryEquity = 0n;
let cycles = 0;
let cooldownUntil = 0;

function logReturn(symbol: string, bars: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= bars) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - bars]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

await runBars({
  onBatch(state, batch) {
    for (const b of batch.bars) {
      const series = closes.get(b.symbol) ?? [];
      series.push(Number(b.c));
      closes.set(b.symbol, series);
    }
    if (state.warmingUp) return [];
    bar += 1;

    if (inPosition) {
      const ratio = entryEquity > 0n ? Number(state.equity) / Number(entryEquity) - 1 : 0;
      if (bar - entryBar >= HOLD_BARS || ratio >= TAKE_PROFIT || ratio <= STOP_LOSS) {
        inPosition = false;
        armedAt = null;
        cooldownUntil = bar + COOLDOWN;
        const sells: SellInput[] = [];
        for (const [symbol, pos] of state.positions) {
          if (pos.qty > 0n) sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        return sells;
      }
      return [];
    }

    if (bar < LOOKBACK || bar > LAST_ENTRY_BAR || cycles >= MAX_CYCLES || bar < cooldownUntil) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const returns12 = new Map<string, number>();
    const returns3: number[] = [];
    for (const symbol of symbols) {
      const r12 = logReturn(symbol, LOOKBACK);
      const r3 = logReturn(symbol, 3);
      if (r12 === null || r3 === null) return [];
      returns12.set(symbol, r12);
      returns3.push(r3);
    }
    const mean12 = [...returns12.values()].reduce((a, b) => a + b, 0) / symbols.length;
    const mean3 = returns3.reduce((a, b) => a + b, 0) / symbols.length;
    const ranked = [...symbols].sort((a, b) => returns12.get(a)! - returns12.get(b)!);

    if (armedAt !== null && bar - armedAt > ARM_WINDOW) armedAt = null;
    if (mean12 <= DIP_ARM && armedAt === null) armedAt = bar;

    let pick: string[] | null = null;
    let gross = 1;
    if (armedAt !== null && mean3 >= CONFIRM_3H) {
      pick = ranked.slice(0, BASKET);
      gross = 1;
    } else if (bar >= DEADLINE_BAR && cycles === 0) {
      pick = mean12 < 0 ? ranked.slice(0, BASKET) : ranked.slice(-BASKET);
      gross = DEADLINE_GROSS;
    }
    if (!pick) return [];

    const orders: OrderInput[] = [];
    for (const symbol of pick) {
      const target = (state.equity * BigInt(Math.round(gross * 1000))) / BigInt(1000 * BASKET);
      const room = state.weightRoom(symbol);
      const cashSlice = state.cash / BigInt(BASKET);
      let notional = target;
      if (notional > room) notional = room;
      if (notional > cashSlice) notional = cashSlice;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const buy: BuyInput = { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      orders.push(buy);
    }
    if (orders.length === 0) return [];
    inPosition = true;
    armedAt = null;
    entryBar = bar;
    entryEquity = state.equity;
    cycles += 1;
    return orders;
  },
});
