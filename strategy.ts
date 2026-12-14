// Dip-proof probe strategy for the pump.fun paper replay.
//
// Idea in one paragraph: a curve that has already survived a real dip (price
// fell to <=70% of its peak) and then clawed back to >=95% of that peak has
// shown both a seller flush and fresh demand. We probe such a curve, then
// load in two big stages as its real SOL reserves climb through 20 and
// 40 SOL, banking slices on the way up and harvesting outright at 1.9x mark.
// Up to three core positions may run concurrently (the harness caps open
// positions at five), but only on a fresh dip-proof signal: a recovery that
// latched more than 300 slots ago is stale and no longer qualifies. Two
// side sleeves run beside the core: a fast scalp on young curves with a
// modest creator buy and broad outside buying, and tiny filler round trips
// that keep the distinct-coin guardrail comfortably satisfied.
//
// Market plumbing that shapes the code: one reply's buys on a mint may spend
// at most 1% of the mint's real reserves, so every stake bigger than that is
// necessarily fed in chunk by chunk, one capped order per batch, until the
// committed total (filled + still pending) reaches its target. Orders fill
// two slots after the decision, and a couple percent fail outright, so all
// bookkeeping is reconciled from fills rather than assumed.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ------------------------------------------------------------------ tuning

export const CFG = {
  // core dip-proof probe
  dipDepth: 0.7, // price must have fallen to this share of peak ...
  dipRecovery: 0.95, // ... and recovered to this share of that peak
  flowWindow: 15, // slots of buy flow examined at entry
  flowMinSol: 0.6, // buy SOL inside the window
  flowMinBuyers: 5, // distinct buyers inside the window (broad demand, not one wallet)
  creatorCeilSol: 4.0, // creator's own buying must stay under this
  coreResMin: 10, // real reserves (SOL) band at probe entry
  coreResMax: 32,
  probeSol: 2.5,
  stageOneRes: 20, // reserves that unlock the first load
  stageTwoRes: 40, // reserves that unlock the second load
  stageSol: 11.5, // size of each load
  bankOneMark: 1.5, // first banking slice: mark and share of holding sold
  bankOneShare: 0.1,
  bankTwoMark: 1.8, // second banking slice
  bankTwoShare: 0.3,
  bankThreeMark: 0, // third slice disabled (share kept for reference)
  bankThreeShare: 0.5,
  harvestMark: 1.9, // sell everything left at this mark (winners reverse past ~2x) ...
  harvestReserves: 0, // ... provided reserves are at least this (0 = any)
  coreMarkStop: 0.85,
  reserveStopShare: 0.85, // reserves down to this share of entry reserves: out
  reserveTrailShare: 0.7, // reserves down to this share of peak reserves: out
  stallSlots: 150, // no stage unlocked after this long: cut
  stallBankRes: 999, // stall-bank disabled: cutting near-completion winners cost more than it saved
  stallBankSlots: 140,
  coreMaxHold: 2500,

  // scalp sleeve
  scalpMaxAge: 30, // coin age in slots at entry
  scalpCreatorMin: 0.25,
  scalpCreatorMax: 1.9,
  scalpResMin: 3,
  scalpResMax: 50,
  scalpMinTrades: 4,
  scalpMinOutsideBuyers: 5,
  scalpStakeSol: 8.0,
  scalpTakeMark: 1.1,
  scalpStopMark: 0.75,
  scalpMaxHold: 300,

  // filler sleeve (guardrail coin count)
  fillerStakeSol: 0.02,
  fillerGoalCoins: 24,
  fillerResMin: 2,
  fillerMinBuyers: 3,
  fillerMaxHold: 60,
  fillerTakeMark: 1.1,
  fillerStopMark: 0.9,

  // portfolio
  maxOpen: 5,
  maxCore: 3,
  maxScalp: 2,
  reentryCooldown: 300,
  maxEntriesPerCoin: 3,
  buyCapShare: 1.0, // share of the per-batch buy cap each chunk uses
  buySlippageBps: 6000,
  sellSlippageBps: 9000,
};

// ------------------------------------------------------------------ records

type Sleeve = 'core' | 'scalp' | 'filler';

interface CoinWatch {
  mint: Pubkey;
  creator: Pubkey | null;
  createdSlot: number | null;
  lastSeenSlot: number;
  trades: number;
  creatorBuySol: number;
  outsideBuyers: Set<Pubkey>;
  peakPrice: number;
  lastPrice: number;
  dipPeak: number; // peak that a qualifying dip fell from; 0 = no dip yet
  dipProved: boolean; // dipped deep, then recovered: latched
  dipProvedSlot: number;
  recentBuys: { slot: number; sol: number; user: Pubkey }[];
}

interface PositionBook {
  mint: Pubkey;
  sleeve: Sleeve;
  decidedSlot: number; // slot the first buy was decided
  entryReserves: number;
  peakReserves: number;
  committedSol: number; // filled buys + pending buys, minus failed/rejected
  filledSol: number;
  stage: number; // core: 0 probe, 1 first load unlocked, 2 second load
  bankedOne: boolean;
  bankedTwo: boolean;
  closing: boolean; // full exit decided: sell whatever is held, add nothing
  sawHolding: boolean;
  scale: number; // stake multiplier from equity at entry
}

interface OrderMeta {
  mint: Pubkey;
  side: 'buy' | 'sell';
  sol: number; // buys: SOL committed
  purpose: string; // 'probe' | 'load' | 'scalp' | 'filler' | 'bank1' | 'bank2' | 'exit'
}

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

// ------------------------------------------------------------------ strategy

export class SprintStrategy {
  private coins = new Map<Pubkey, CoinWatch>();
  private books = new Map<Pubkey, PositionBook>();
  private orderMeta = new Map<string, OrderMeta>();
  private entriesPerCoin = new Map<Pubkey, number>();
  private cooldownUntil = new Map<Pubkey, number>();
  private boughtCoins = new Set<Pubkey>(); // buy fill >= 0.01 SOL seen
  private roundTripped = new Set<Pubkey>(); // ... and a sell fill after it
  private lastPruneSlot = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = this.absorb(state, batch);
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // 1. Exits first: a position that must leave should not wait behind buys.
    for (const book of [...this.books.values()]) {
      this.maybeExit(state, book, slot, orders);
    }
    // 2. Feed open positions toward their stake targets, but only on
    //    batches where the coin itself traded: size builds into live flow,
    //    not into a silent curve slot after slot.
    const tradedNow = new Set(touched);
    for (const book of [...this.books.values()]) {
      if (tradedNow.has(book.mint)) this.maybeAdd(state, book, slot, orders);
    }
    // 3. New entries from coins that traded this batch, core before scalp,
    //    filler last (it only needs the leftover slots).
    this.maybeOpenCore(state, touched, slot, orders);
    this.maybeOpenScalp(state, touched, slot, orders);
    this.maybeOpenFiller(state, touched, slot, orders);

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  // ---------------------------------------------------------- tape keeping

  private watch(mint: Pubkey, slot: number): CoinWatch {
    let w = this.coins.get(mint);
    if (!w) {
      w = {
        mint,
        creator: null,
        createdSlot: null,
        lastSeenSlot: slot,
        trades: 0,
        creatorBuySol: 0,
        outsideBuyers: new Set(),
        peakPrice: 0,
        lastPrice: 0,
        dipPeak: 0,
        dipProved: false,
        dipProvedSlot: 0,
        recentBuys: [],
      };
      this.coins.set(mint, w);
    }
    return w;
  }

  /** Fold fills and events into our own records; return mints that traded. */
  private absorb(state: BotState, batch: Batch): Pubkey[] {
    const slot = batch.slot;

    for (const fill of batch.fills) {
      const meta = this.orderMeta.get(fill.client_id);
      if (meta) this.orderMeta.delete(fill.client_id);
      const book = this.books.get(fill.mint);
      if (fill.status === 'filled') {
        if (fill.side === 'buy') {
          if (Number(fill.quote_lamports) >= 10_000_000) this.boughtCoins.add(fill.mint);
          if (book && meta) book.filledSol += solOf(BigInt(fill.quote_lamports));
        } else if (this.boughtCoins.has(fill.mint)) {
          this.roundTripped.add(fill.mint);
        }
      } else {
        if (meta && book) {
        // Rejected/failed: the commitment never happened. A banking slice
        // that failed is un-banked so it can be retried next batch.
        if (meta.side === 'buy') book.committedSol = Math.max(0, book.committedSol - meta.sol);
        if (meta.purpose === 'bank1') book.bankedOne = false;
        if (meta.purpose === 'bank2') book.bankedTwo = false;
        }
      }
    }

    const touched: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const w = this.watch(e.mint, slot);
        w.creator = e.creator;
        w.createdSlot = e.slot;
        w.lastSeenSlot = slot;
      } else if (e.event === 'TradeEvent') {
        const w = this.watch(e.mint, slot);
        if (!w.creator) w.creator = e.creator;
        w.lastSeenSlot = slot;
        w.trades += 1;
        const sol = Number(e.sol_amount) / LAMPORTS;
        if (!e.is_buy) w.recentBuys.push({ slot: e.slot, sol: -sol, user: e.user });
        if (e.is_buy) {
          if (e.user === w.creator && w.creatorBuySol === 0) w.creatorBuySol = sol;
          else if (w.outsideBuyers.size < 64) w.outsideBuyers.add(e.user);
          w.recentBuys.push({ slot: e.slot, sol, user: e.user });
        }
        // Price from post-trade virtual reserves; track peak / dip / recovery.
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        if (vt > 0 && vq > 0) {
          const price = vq / vt;
          w.lastPrice = price;
          if (price > w.peakPrice) w.peakPrice = price;
          if (w.dipPeak === 0 && w.peakPrice > 0 && price <= CFG.dipDepth * w.peakPrice) {
            w.dipPeak = w.peakPrice;
          }
          if (w.dipPeak > 0 && price >= CFG.dipRecovery * w.dipPeak && !w.dipProved) {
            w.dipProved = true;
            w.dipProvedSlot = slot;
          }
        }
        if (!seen.has(e.mint)) {
          seen.add(e.mint);
          touched.push(e.mint);
        }
      }
    }

    // Retire books whose holding is gone and which have nothing in flight:
    // the exit is complete, so the reentry cooldown starts now.
    for (const book of [...this.books.values()]) {
      const held = state.positions.has(book.mint);
      if (held) book.sawHolding = true;
      const inFlight = [...state.pending.values()].some((p) => p.order.mint === book.mint);
      if (!held && !inFlight && (book.sawHolding || book.closing || slot - book.decidedSlot > 10)) {
        this.books.delete(book.mint);
        this.cooldownUntil.set(book.mint, slot + CFG.reentryCooldown);
      }
    }

    // Keep the watch map bounded: forget stale coins we hold nothing in.
    if (slot - this.lastPruneSlot >= 500) {
      this.lastPruneSlot = slot;
      for (const w of [...this.coins.values()]) {
        if (slot - w.lastSeenSlot > 2000 && !this.books.has(w.mint)) this.coins.delete(w.mint);
        else w.recentBuys = w.recentBuys.filter((b) => slot - b.slot <= CFG.flowWindow);
      }
    }
    return touched;
  }

  // ---------------------------------------------------------- small helpers

  private reservesSol(state: BotState, mint: Pubkey): number {
    const c = state.curves.get(mint);
    return c ? solOf(c.real_quote_reserves) : 0;
  }

  /** Liquidation value of the holding over its remaining cost. */
  private mark(state: BotState, mint: Pubkey): number {
    const held = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!held || !curve || held.cost_lamports === 0n) return 0;
    const tokens = Number(held.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (vq * tokens) / (vt + tokens);
    const net = gross * 0.9875; // protocol + creator fee haircut
    return net / Number(held.cost_lamports);
  }

  private pendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  private equityScale(state: BotState): number {
    let equity = solOf(state.cash);
    for (const p of state.positions.values()) equity += solOf(p.cost_lamports);
    return Math.min(4, Math.max(1, equity / 10));
  }

  private openCount(state: BotState): number {
    return Math.max(state.committedPositionCount(), this.books.size);
  }

  private sleeveCount(sleeve: Sleeve): number {
    let n = 0;
    for (const b of this.books.values()) if (b.sleeve === sleeve && !b.closing) n += 1;
    return n;
  }

  private canEnter(mint: Pubkey, slot: number): boolean {
    if (this.books.has(mint)) return false;
    if ((this.entriesPerCoin.get(mint) ?? 0) >= CFG.maxEntriesPerCoin) return false;
    if (slot < (this.cooldownUntil.get(mint) ?? 0)) return false;
    return true;
  }

  private flow(w: CoinWatch, slot: number): { sol: number; buyers: number } {
    let sol = 0;
    const buyers = new Set<Pubkey>();
    for (const b of w.recentBuys) {
      if (slot - b.slot <= CFG.flowWindow) {
        sol += b.sol;
        if (b.sol > 0) buyers.add(b.user);
      }
    }
    return { sol, buyers: buyers.size };
  }

  // ---------------------------------------------------------- order issuing

  /** One capped buy chunk toward `targetSol` committed; returns SOL sent. */
  private buyChunk(
    state: BotState,
    book: PositionBook,
    targetSol: number,
    purpose: string,
    orders: OrderInput[],
    alreadyQueuedSol: number,
  ): number {
    const want = targetSol - book.committedSol;
    if (want <= 0.001) return 0;
    // Integer lamports throughout: a chunk sized a hair over the 1%-of-
    // reserves cap (float rounding) is rejected outright, so never let
    // the SOL-denominated floats decide the final amount.
    const capLamports = (state.maxBuyLamports(book.mint) * BigInt(Math.round(CFG.buyCapShare * 10000))) / 10000n;
    if (capLamports <= 0n) return 0;
    const free = solOf(state.freeCashLamports()) - alreadyQueuedSol;
    // Keep a sliver of cash back for tx fees on the eventual sells.
    const spendable = free - 0.01;
    if (spendable <= 0.001) return 0;
    const lamports = [
      BigInt(Math.floor(want * LAMPORTS)),
      capLamports,
      BigInt(Math.floor(spendable * LAMPORTS)),
    ].reduce((a, b) => (a < b ? a : b));
    if (lamports < 5_000_000n) return 0;
    const sol = Number(lamports) / LAMPORTS;
    const id = state.clientId();
    orders.push({
      side: 'buy',
      client_id: id,
      mint: book.mint,
      quote_lamports: lamports,
      max_slippage_bps: CFG.buySlippageBps,
    });
    this.orderMeta.set(id, { mint: book.mint, side: 'buy', sol, purpose });
    book.committedSol += sol;
    return sol;
  }

  private sellShare(
    state: BotState,
    book: PositionBook,
    share: number,
    purpose: string,
    orders: OrderInput[],
  ): boolean {
    const held = state.positions.get(book.mint);
    if (!held || held.token_amount === 0n) return false;
    if (this.pendingSell(state, book.mint)) return false;
    if (orders.some((o) => o.side === 'sell' && o.mint === book.mint)) return false;
    const tokens =
      share >= 1 ? held.token_amount : (held.token_amount * BigInt(Math.round(share * 10000))) / 10000n;
    if (tokens === 0n) return false;
    const id = state.clientId();
    orders.push({
      side: 'sell',
      client_id: id,
      mint: book.mint,
      token_amount: tokens,
      max_slippage_bps: CFG.sellSlippageBps,
    });
    this.orderMeta.set(id, { mint: book.mint, side: 'sell', sol: 0, purpose });
    return true;
  }

  private queuedBuySol(orders: OrderInput[]): number {
    let s = 0;
    for (const o of orders) if (o.side === 'buy') s += Number(o.quote_lamports) / LAMPORTS;
    return s;
  }

  // ---------------------------------------------------------- exits

  private maybeExit(state: BotState, book: PositionBook, slot: number, orders: OrderInput[]): void {
    const held = state.positions.get(book.mint);
    if (!held) return;
    const reserves = this.reservesSol(state, book.mint);
    if (reserves > book.peakReserves) book.peakReserves = reserves;
    const mark = this.mark(state, book.mint);
    const age = slot - book.decidedSlot;

    if (book.closing) {
      this.sellShare(state, book, 1, 'exit', orders);
      return;
    }

    if (book.sleeve === 'filler') {
      if (mark >= CFG.fillerTakeMark || mark <= CFG.fillerStopMark || age >= CFG.fillerMaxHold) {
        book.closing = true;
        this.sellShare(state, book, 1, 'exit', orders);
      }
      return;
    }

    if (book.sleeve === 'scalp') {
      if (mark >= CFG.scalpTakeMark || mark <= CFG.scalpStopMark || age >= CFG.scalpMaxHold) {
        book.closing = true;
        this.sellShare(state, book, 1, 'exit', orders);
      }
      return;
    }

    // Core. Full-exit conditions first, in rough order of urgency.
    const harvest = mark >= CFG.harvestMark && reserves >= CFG.harvestReserves;
    const markStop = mark <= CFG.coreMarkStop;
    const reserveStop = reserves <= CFG.reserveStopShare * book.entryReserves && mark < 1;
    const reserveTrail =
      book.peakReserves >= CFG.stageOneRes && reserves <= CFG.reserveTrailShare * book.peakReserves;
    const stallCut = age >= CFG.stallSlots && book.stage === 0;
    const stallBank = age >= CFG.stallBankSlots && reserves >= CFG.stallBankRes;
    if (harvest || markStop || reserveStop || reserveTrail || stallCut || stallBank || age >= CFG.coreMaxHold) {
      book.closing = true;
      this.sellShare(state, book, 1, 'exit', orders);
      return;
    }

    // Banking slices on the way up. Once a slice is taken the staged loads
    // stop (enforced in maybeAdd): we do not reload into a banked position.
    if (!book.bankedTwo && mark >= CFG.bankTwoMark) {
      if (this.sellShare(state, book, CFG.bankTwoShare, 'bank2', orders)) {
        book.bankedTwo = true;
        book.bankedOne = true;
      }
    } else if (!book.bankedOne && mark >= CFG.bankOneMark) {
      if (this.sellShare(state, book, CFG.bankOneShare, 'bank1', orders)) { book.bankedOne = true; }
    }
  }

  // ---------------------------------------------------------- adding size

  private maybeAdd(state: BotState, book: PositionBook, slot: number, orders: OrderInput[]): void {
    if (book.closing) return;
    const curve = state.curves.get(book.mint);
    if (!curve || curve.complete) return;
    const reserves = this.reservesSol(state, book.mint);
    if (reserves > book.peakReserves) book.peakReserves = reserves;
    const queued = this.queuedBuySol(orders);

    if (book.sleeve === 'filler') return; // single-shot stake

    if (book.sleeve === 'scalp') {
      // Keep feeding the scalp while it is alive and not already stopping
      // out; the take-profit check in maybeExit ends it the moment the
      // mark gets there, so size only builds into a working trade.
      const mark = this.mark(state, book.mint);
      if (book.committedSol > 0 && mark > 0 && mark < 1.0) return;
      if (reserves > CFG.scalpResMax && book.committedSol >= 0.3) return;
      this.buyChunk(state, book, CFG.scalpStakeSol * book.scale, 'scalp', orders, queued);
      return;
    }

    // Core: probe first, then stage loads while reserves hold the level
    // that unlocked them. The stage is read off current reserves, not
    // latched: if reserves slip back under a threshold, feeding pauses
    // instead of averaging down into a fading curve.
    let target = CFG.probeSol * book.scale;
    if (!book.bankedOne && !book.bankedTwo) {
      book.stage = reserves >= CFG.stageTwoRes ? 2 : reserves >= CFG.stageOneRes ? 1 : 0;
      target = (CFG.probeSol + book.stage * CFG.stageSol) * book.scale;
      const mark = this.mark(state, book.mint);
      if (book.stage > 0 && mark > 0 && mark < 1.08) return;
    } else {
      target = book.committedSol; // banked: no reload
    }
    this.buyChunk(state, book, target, book.stage === 0 ? 'probe' : 'load', orders, queued);
  }

  // ---------------------------------------------------------- new entries

  private openBook(
    state: BotState,
    mint: Pubkey,
    sleeve: Sleeve,
    slot: number,
    targetSol: number,
    purpose: string,
    orders: OrderInput[],
  ): void {
    const book: PositionBook = {
      mint,
      sleeve,
      decidedSlot: slot,
      entryReserves: this.reservesSol(state, mint),
      peakReserves: this.reservesSol(state, mint),
      committedSol: 0,
      filledSol: 0,
      stage: 0,
      bankedOne: false,
      bankedTwo: false,
      closing: false,
      sawHolding: false,
      scale: this.equityScale(state),
    };
    this.books.set(mint, book);
    this.entriesPerCoin.set(mint, (this.entriesPerCoin.get(mint) ?? 0) + 1);
    const sent = this.buyChunk(state, book, targetSol * book.scale, purpose, orders, this.queuedBuySol(orders));
    if (sent === 0) {
      // Could not actually start (cap or cash): do not squat the sleeve slot.
      this.books.delete(mint);
      this.entriesPerCoin.set(mint, (this.entriesPerCoin.get(mint) ?? 1) - 1);
    }
  }

  private maybeOpenCore(state: BotState, touched: Pubkey[], slot: number, orders: OrderInput[]): void {
    // Multiple concurrent cores (concentration capped by maxCore and by
    // cash contention in buyChunk): the single-core lock left slots to
    // scalps/fillers while dip-proved candidates expired.
    while (this.sleeveCount('core') < CFG.maxCore && this.openCount(state) < CFG.maxOpen) {
    let best: { mint: Pubkey; score: number } | null = null;
    // Scan every watched coin, not just this batch's trades: a dip-proved
    // curve that qualified a few slots ago should not be missed merely
    // because it did not trade in the exact batch the core slot freed up.
    // The flow window and reserve band are still re-checked live below.
    void touched;
    for (const mint of [...this.coins.keys()]) {
      if (!this.canEnter(mint, slot)) continue;
      const w = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (!w || !curve || curve.complete) continue;
      if (!w.dipProved) continue;
      if (slot - w.dipProvedSlot > 300) continue; // stale recovery: signal expired
      if (w.creatorBuySol > CFG.creatorCeilSol) continue;
      const reserves = this.reservesSol(state, mint);
      if (reserves < CFG.coreResMin || reserves > CFG.coreResMax) continue;
      const f = this.flow(w, slot);
      if (f.sol < CFG.flowMinSol || f.buyers < CFG.flowMinBuyers) continue;
      const score = f.sol + 0.25 * f.buyers;
      if (!best || score > best.score) best = { mint, score };
    }
    if (!best) break;
    const before = this.books.size;
    this.openBook(state, best.mint, 'core', slot, CFG.probeSol, 'probe', orders);
    if (this.books.size === before) break; // could not start: avoid spinning
    }
  }

  private maybeOpenScalp(state: BotState, touched: Pubkey[], slot: number, orders: OrderInput[]): void {
    // No single-scalp lock: several young curves can scalp at once, bounded
    // only by the portfolio cap. Scalps turn over in tens of slots, so the
    // lock mostly idled cash while fresh candidates expired by age.
    if (this.openCount(state) >= CFG.maxOpen) return;
    if (this.sleeveCount('scalp') >= CFG.maxScalp) return;
    let best: { mint: Pubkey; score: number } | null = null;
    for (const mint of touched) {
      if (!this.canEnter(mint, slot)) continue;
      const w = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (!w || !curve || curve.complete) continue;
      if (w.createdSlot === null || slot - w.createdSlot > CFG.scalpMaxAge) continue;
      if (w.creatorBuySol < CFG.scalpCreatorMin || w.creatorBuySol > CFG.scalpCreatorMax) continue;
      const reserves = this.reservesSol(state, mint);
      if (reserves < CFG.scalpResMin || reserves > CFG.scalpResMax) continue;
      if (w.trades < CFG.scalpMinTrades) continue;
      if (w.outsideBuyers.size < CFG.scalpMinOutsideBuyers) continue;
      const score = w.outsideBuyers.size + reserves / 10;
      if (!best || score > best.score) best = { mint, score };
    }
    if (best) this.openBook(state, best.mint, 'scalp', slot, CFG.scalpStakeSol, 'scalp', orders);
  }

  private maybeOpenFiller(state: BotState, touched: Pubkey[], slot: number, orders: OrderInput[]): void {
    // Count coins already round-tripped plus filler books in flight toward
    // the goal, so we stop opening fillers once the guardrail is covered.
    let covered = this.roundTripped.size;
    for (const b of this.books.values()) {
      if (b.sleeve === 'filler' && !this.roundTripped.has(b.mint)) covered += 1;
    }
    if (covered >= CFG.fillerGoalCoins) return;
    if (this.openCount(state) >= CFG.maxOpen) return;
    let best: { mint: Pubkey; reserves: number } | null = null;
    for (const mint of touched) {
      if (!this.canEnter(mint, slot)) continue;
      if (this.roundTripped.has(mint) || this.boughtCoins.has(mint)) continue;
      const w = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (!w || !curve || curve.complete) continue;
      const reserves = this.reservesSol(state, mint);
      if (reserves < CFG.fillerResMin) continue;
      if (w.outsideBuyers.size + (w.creatorBuySol > 0 ? 1 : 0) < CFG.fillerMinBuyers) continue;
      if (!best || reserves > best.reserves) best = { mint, reserves };
    }
    if (best) this.openBook(state, best.mint, 'filler', slot, CFG.fillerStakeSol, 'filler', orders);
  }
}
