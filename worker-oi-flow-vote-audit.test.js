// АУДИТ 29.12.2026 кръг 2 (собственик, независим преглед на commit d724d24) -
// т.1/2/26/29/30: "OI е участие, абсолютният поток е посочен контекст,
// делтата е промяна. UNKNOWN/FLAT не са потвърждение, а изчерпване не
// означава автоматичен обрат." Поведенчески тестове за ВСяка от
// посочените поправки - симетрични LONG/SHORT + липсващи данни, доказващи
// конкретния резултат (не само "тестовете станаха зелени").
import { describe, it, expect } from 'vitest';
import * as worker from './worker/worker.js';
import fs from 'node:fs';

const {
  calcTrapScore, calcFlowWarmingScore, calcAuctionQualityScore, calcValueMigrationScore,
  calcLiquidationGravityScore, getLiquidationGravityTier,
  getTrapTier, getFlowWarmingTier, getAuctionQualityTier, getValueMigrationTier,
  interpretOiPriceCross,
} = worker;

const workerSrc = fs.readFileSync(new URL('./worker/worker.js', import.meta.url), 'utf8');

describe('(1) calcTrapScore - само абсолютно ниво гласува, делтата вече НЕ може да потвърди посока сама (т.1/2/26/29/30)', () => {
  it('70% продавачи (takerBuyPressure:30), но положителна делта - бичият OR вече НЕ потвърждава LONG', () => {
    const r = calcTrapScore({ symbol: 'BTC', sweepBullish: true, sweepBearish: false, takerBuyPressure: 30, oiDeltaPct: 1, volAccel: { ratio: 5 } });
    expect(r.hasHardFactorLong).toBe(false);
  });
  it('огледално за SHORT - 70% купувачи (takerBuyPressure:70), отрицателна делта вече не потвърждава SHORT', () => {
    const r = calcTrapScore({ symbol: 'BTC', sweepBullish: false, sweepBearish: true, takerBuyPressure: 70, oiDeltaPct: -1, volAccel: { ratio: 5 } });
    expect(r.hasHardFactorShort).toBe(false);
  });
  it('точно 50% е честно неутрално - НИТО bullishAbsorbed, НИТО bearishAbsorbed (преди: >=50/<=50 броеше и двете)', () => {
    const r = calcTrapScore({ symbol: 'BTC', sweepBullish: true, sweepBearish: true, takerBuyPressure: 50, oiDeltaPct: 1, volAccel: { ratio: 5 } });
    expect(r.hasHardFactorLong).toBe(false);
    expect(r.hasHardFactorShort).toBe(false);
  });
  it('реално ниво потвърждава (>50 за LONG, <50 за SHORT) -> hasHardFactor true, симетрично', () => {
    const long = calcTrapScore({ symbol: 'BTC', sweepBullish: true, sweepBearish: false, takerBuyPressure: 60, oiDeltaPct: null, volAccel: null });
    const short = calcTrapScore({ symbol: 'BTC', sweepBullish: false, sweepBearish: true, takerBuyPressure: 40, oiDeltaPct: null, volAccel: null });
    expect(long.hasHardFactorLong).toBe(true);
    expect(short.hasHardFactorShort).toBe(true);
  });
  it('липсващ takerBuyPressure (null) -> hasHardFactor false и за двете, не произволно потвърждение', () => {
    const r = calcTrapScore({ symbol: 'BTC', sweepBullish: true, sweepBearish: true, takerBuyPressure: null, oiDeltaPct: null, volAccel: null });
    expect(r.hasHardFactorLong).toBe(false);
    expect(r.hasHardFactorShort).toBe(false);
  });
});

describe('(2) interpretOiPriceCross - FLAT цена вече не се третира като DOWN (т.1/2/26/29/30)', () => {
  it("priceDirection='flat' + значима OI делта нагоре -> 'flat' (честно), НЕ 'short_continuation'", () => {
    expect(interpretOiPriceCross('flat', 5)).toBe('flat');
  });
  it("priceDirection=null -> 'unknown' (честно UNKNOWN, не фабрикувано)", () => {
    expect(interpretOiPriceCross(null, 5)).toBe('unknown');
  });
  it("priceDirection='up' реално поведение остава непроменено (long_continuation/long_exhaustion_risk)", () => {
    expect(interpretOiPriceCross('up', 5)).toBe('long_continuation');
    expect(interpretOiPriceCross('up', -5)).toBe('long_exhaustion_risk');
  });
  it("priceDirection='down' реално поведение остава непроменено (short_continuation)", () => {
    expect(interpretOiPriceCross('down', 5)).toBe('short_continuation');
  });
  it('нищожна OI делта (под прага) -> flat, независимо от посоката на цената', () => {
    expect(interpretOiPriceCross('up', 0.5)).toBe('flat');
    expect(interpretOiPriceCross('down', -0.5)).toBe('flat');
  });
  it("caller-ът в scanSymbolSignals подава warming.direction директно (тристепенно), не boolean warming.direction==='up'", () => {
    expect(workerSrc).toContain('const oiCross = interpretOiPriceCross(warming.direction, oiDeltaPct);');
    expect(workerSrc).not.toContain("interpretOiPriceCross(warming.direction === 'up'");
  });
});

describe("(3) fundingOK/oiReversal - липсващи данни не гласуват, изчерпване не е доказан обрат (source guard на точния wiring)", () => {
  it('fundingOK изисква РЕАЛНА стойност под прага - null вече не минава за "OK"', () => {
    expect(workerSrc).toContain('const fundingOK = fundingCycle != null && fundingCycle < TOP_WATCH_FUNDING_MIN;');
    expect(workerSrc).not.toContain('const fundingOK = fundingCycle == null ||');
  });
  it("oiReversal вече НЕ включва 'long_exhaustion_risk' - само истинско 'short_continuation'", () => {
    expect(workerSrc).toContain("const oiReversal = oiCross === 'short_continuation';");
    expect(workerSrc).not.toContain("oiReversal = oiCross === 'short_continuation' || oiCross === 'long_exhaustion_risk'");
  });
});

describe('(4) calcAuctionQualityScore/calcValueMigrationScore/calcLiquidationGravityScore - OI премахнат от hard-factor гласуването, поток по ниво (т.1/2/26/29/30)', () => {
  // widthPct=(101-99)/poc*100 ≈ 2% (<6% тесен); skewRatio=(poc-val)/(vah-val)-0.5.
  const pocSkewedLong = { price: 100.5 }; // (100.5-99)/2-0.5=0.25 >= 0.15 -> isSkewedLong
  const pocSkewedShort = { price: 99.5 }; // (99.5-99)/2-0.5=-0.25 <= -0.15 -> isSkewedShort
  const vah = 101, val = 99;

  it('AUCTION: тясно+skew LONG (POC близо до VAH), но 70% продавачи (takerBuyPressure:30) с положителна OI делта -> hasHardFactorLong false (OI вече не компенсира нивото)', () => {
    const r = calcAuctionQualityScore({ poc: pocSkewedLong, vah, val, oiDeltaPct: 5, takerBuyPressure: 30, volAccel: { tier: 'hot' } });
    expect(r.hasHardFactorLong).toBe(false);
  });
  it('AUCTION: същата структура, но реално ниво>50% -> hasHardFactorLong true', () => {
    const r = calcAuctionQualityScore({ poc: pocSkewedLong, vah, val, oiDeltaPct: null, takerBuyPressure: 65, volAccel: { tier: 'hot' } });
    expect(r.hasHardFactorLong).toBe(true);
  });
  it('AUCTION: огледално SHORT - тясно+skew SHORT (POC близо до VAL), реално ниво<50% -> hasHardFactorShort true, но 70% купувачи с отрицателна OI делта -> false', () => {
    const confirmed = calcAuctionQualityScore({ poc: pocSkewedShort, vah, val, oiDeltaPct: null, takerBuyPressure: 35, volAccel: { tier: 'hot' } });
    expect(confirmed.hasHardFactorShort).toBe(true);
    const blocked = calcAuctionQualityScore({ poc: pocSkewedShort, vah, val, oiDeltaPct: -5, takerBuyPressure: 70, volAccel: { tier: 'hot' } });
    expect(blocked.hasHardFactorShort).toBe(false);
  });
  it('AUCTION: липсващ takerBuyPressure -> hasHardFactor false и за двете посоки, независимо от OI', () => {
    const r = calcAuctionQualityScore({ poc: pocSkewedLong, vah, val, oiDeltaPct: 10, takerBuyPressure: null, volAccel: null });
    expect(r.hasHardFactorLong).toBe(false);
    expect(r.hasHardFactorShort).toBe(false);
  });

  const candleAt = (close) => ({ high: close + 0.1, low: close - 0.1, close, volume: 100 });
  const today = Array.from({ length: 5 }, () => candleAt(110));
  const yesterday = Array.from({ length: 5 }, () => candleAt(100));

  it('MIGRATION: POC мигрирал нагоре (migratingUp), но 70% продавачи -> hasHardFactorLong false, дори при положителна OI делта', () => {
    const r = calcValueMigrationScore({ todayCandles: today, yesterdayCandles: yesterday, oiDeltaPct: 5, takerBuyPressure: 30, volAccel: null });
    expect(r.migrationPct).toBeGreaterThan(0);
    expect(r.hasHardFactorLong).toBe(false);
  });
  it('MIGRATION: огледално SHORT - мигрирал надолу + реално ниво<50% -> hasHardFactorShort true', () => {
    const r = calcValueMigrationScore({ todayCandles: yesterday, yesterdayCandles: today, oiDeltaPct: null, takerBuyPressure: 35, volAccel: null });
    expect(r.migrationPct).toBeLessThan(0);
    expect(r.hasHardFactorShort).toBe(true);
  });

  it('LIQ GRAVITY: клъстер над цената (LONG посока), 70% продавачи -> hasHardFactorLong false въпреки положителна OI делта', () => {
    const r = calcLiquidationGravityScore({ price: 100000, cluster: { price: 100100, usd: 5e6 }, oiDeltaPct: 5, takerBuyPressure: 30, volAccel: { tier: 'hot' } });
    expect(r.hasHardFactorLong).toBe(false);
  });
  it('LIQ GRAVITY: симетрично SHORT - клъстер под цената, реално ниво<50% -> hasHardFactorShort true', () => {
    const r = calcLiquidationGravityScore({ price: 100000, cluster: { price: 99900, usd: 5e6 }, oiDeltaPct: null, takerBuyPressure: 35, volAccel: { tier: 'hot' } });
    expect(r.hasHardFactorShort).toBe(true);
  });
});

describe('(5) calcFlowWarmingScore - OI участие вече БЕЗ посока, flow гласува по ниво+ускорение (т.1/2/26/29/30 + "FLOW WARMING не е извън обхвата")', () => {
  it('OI ускорява НАДОЛУ (oiDelta15m отрицателна), но flow реално потвърждава LONG (ниво>50% И ускоряваща делта) -> hasHardFactorLong true (OI вече не гейтва по знак)', () => {
    const r = calcFlowWarmingScore({ symbol: 'BTC', oiDelta15m: -10, takerDelta15m: 5, takerBuyPressure: 60, volAccel: null, chg1h: null });
    expect(r.hasHardFactorLong).toBe(true);
  });
  it('огледално SHORT - OI ускорява НАГОРЕ, flow реално потвърждава SHORT -> hasHardFactorShort true', () => {
    const r = calcFlowWarmingScore({ symbol: 'BTC', oiDelta15m: 10, takerDelta15m: -5, takerBuyPressure: 40, volAccel: null, chg1h: null });
    expect(r.hasHardFactorShort).toBe(true);
  });
  it('делта положителна (takerAccelUp порядък), но нивото реално е под 50% (мнозинство продавачи) -> hasHardFactorLong false (делтата сама не гласува)', () => {
    const r = calcFlowWarmingScore({ symbol: 'BTC', oiDelta15m: 10, takerDelta15m: 5, takerBuyPressure: 30, volAccel: null, chg1h: null });
    expect(r.hasHardFactorLong).toBe(false);
  });
  it('липсващ OI (null) -> oiAccelerating false -> hasHardFactor false и за двете, въпреки валиден flow', () => {
    const r = calcFlowWarmingScore({ symbol: 'BTC', oiDelta15m: null, takerDelta15m: 5, takerBuyPressure: 60, volAccel: null, chg1h: null });
    expect(r.hasHardFactorLong).toBe(false);
    expect(r.hasHardFactorShort).toBe(false);
  });
});
