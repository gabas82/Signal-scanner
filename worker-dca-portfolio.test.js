// DCA ПОРТФЕЙЛЕН АНАЛИЗ §6 (2026-11-30, директива на собственика -
// продължение на DCA v2, сравнение при 1/4/6/10 едновременно отворени
// позиции). Покрива:
// (A) makeDcaSizeHybridShareCapped / e_hybrid_b3_d - новата комбинирана B3+D
//     стратегия.
// (B) simulateDcaPortfolio - всички-неблагоприятни и частично-възстановени
//     сценарии, totalCapitalPool изчерпване.
// (C) compareDcaPortfolioStrategies - sweep таблицата.
// (D) /dca-portfolio-compare ендпойнт.
import { describe, it, expect } from 'vitest';
import {
  DCA_V2_STRATEGIES, DCA2_SUGGESTED_PROGRESSIVE_BOUNCE,
  simulateDcaPortfolio, compareDcaPortfolioStrategies, simulateDcaPnlRecovery,
} from './worker/worker.js';
import worker from './worker/worker.js';

describe('(A) e_hybrid_b3_d - комбиниран B3+D', () => {
  it('ограничава С-формулата от B3-овия ФИКСИРАН дял на ТОВА ниво (не споделен пул като D)', () => {
    const fn = DCA_V2_STRATEGIES.e_hybrid_b3_d;
    const ctx = { level: 1, baseMargin: 10, prevAvg: 100, prevTotalMargin: 10, prevTotalQty: 0.3, triggerPrice: 86.66667, leverage: 3, side: 'long', targetBouncePctByLevel: [5, 5, 5] };
    const result = fn(ctx);
    // totalBudget=100 (10/0.10), levelCap на ниво1 = 100*0.60=60
    expect(result).toBeLessThanOrEqual(60 + 1e-6);
    expect(result).toBeGreaterThan(0);
  });

  it('приема ненулев targetBouncePctByLevel per level (не-еднакъв отскок)', () => {
    const sim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'e_hybrid_b3_d', targetBouncePctByLevel: DCA2_SUGGESTED_PROGRESSIVE_BOUNCE, recoverThroughLevel: 3 });
    expect(sim.levels[1].requiredBouncePct).toBeCloseTo(DCA2_SUGGESTED_PROGRESSIVE_BOUNCE[0], 1);
  });
});

describe('(B) simulateDcaPortfolio', () => {
  it('невалиден вход -> null', () => {
    expect(simulateDcaPortfolio({ numPositions: 0, baseMargin: 10, side: 'long', entryPrice: 100, strategyKey: 'a_production_doubling' })).toBeNull();
  });

  it('всички позиции неблагоприятни (recoveredFraction=0) - totalFreedMargin=0, totalRealizedPnl=0, totalCapitalCommitted = N * last.totalMargin', () => {
    const port = simulateDcaPortfolio({ numPositions: 4, baseMargin: 10, side: 'long', entryPrice: 100, symbol: 'THE', strategyKey: 'a_production_doubling', adverseLevels: 2, recoveredFraction: 0 });
    expect(port.totalFreedMargin).toBe(0);
    expect(port.totalRealizedPnl).toBe(0);
    expect(port.totalUnrealizedPnl).toBeLessThan(0); // неблагоприятно движение -> нереализирана загуба
    expect(port.maxDrawdownUsd).toBeGreaterThan(0);
    const single = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 2 });
    expect(port.totalCapitalCommitted).toBeCloseTo(4 * single.levels[single.levels.length - 1].totalMargin, 5);
  });

  it('всички позиции се възстановяват (recoveredFraction=1) - нереализиран PnL/drawdown = 0, реализираният PnL/freedMargin > 0', () => {
    const port = simulateDcaPortfolio({ numPositions: 4, baseMargin: 10, side: 'long', entryPrice: 100, symbol: 'THE', strategyKey: 'a_production_doubling', adverseLevels: 1, recoveredFraction: 1 });
    expect(port.totalUnrealizedPnl).toBe(0);
    expect(port.maxDrawdownUsd).toBe(0);
    expect(port.totalRealizedPnl).toBeGreaterThan(0);
    expect(port.totalFreedMargin).toBeGreaterThan(0);
  });

  it('смесен сценарий (recoveredFraction=0.5) - метриките са сума от двете групи', () => {
    const port = simulateDcaPortfolio({ numPositions: 4, baseMargin: 10, side: 'long', entryPrice: 100, symbol: 'THE', strategyKey: 'a_production_doubling', adverseLevels: 2, recoveredFraction: 0.5 });
    expect(port.recoveredCount).toBe(2);
    expect(port.totalRealizedPnl).toBeGreaterThan(0);
    expect(port.totalUnrealizedPnl).toBeLessThan(0);
  });

  it('totalCapitalPool, изчерпан капитал -> capitalExhausted=true, freeCapitalAfterReserve<0', () => {
    const port = simulateDcaPortfolio({ numPositions: 10, baseMargin: 10, side: 'long', entryPrice: 100, symbol: 'THE', strategyKey: 'a_production_doubling', adverseLevels: 3, recoveredFraction: 0, totalCapitalPool: 100 });
    expect(port.capitalExhausted).toBe(true);
    expect(port.freeCapitalAfterReserve).toBeLessThan(0);
  });

  it('totalCapitalPool, достатъчен капитал -> capitalExhausted=false, freeCapitalAfterReserve>0', () => {
    const port = simulateDcaPortfolio({ numPositions: 1, baseMargin: 10, side: 'long', entryPrice: 100, symbol: 'THE', strategyKey: 'a_production_doubling', adverseLevels: 1, recoveredFraction: 0, totalCapitalPool: 1000 });
    expect(port.capitalExhausted).toBe(false);
    expect(port.freeCapitalAfterReserve).toBeGreaterThan(0);
  });

  it('SHORT - същата логика работи симетрично', () => {
    const port = simulateDcaPortfolio({ numPositions: 4, baseMargin: 10, side: 'short', entryPrice: 100, symbol: 'THE', strategyKey: 'a_production_doubling', adverseLevels: 2, recoveredFraction: 0.5 });
    expect(port.totalRealizedPnl).toBeGreaterThan(0);
    expect(port.totalUnrealizedPnl).toBeLessThan(0);
  });

  it('liquidationRiskCount отчита позиции, замръзнали поради structuralSl/liquidation', () => {
    const port = simulateDcaPortfolio({ numPositions: 4, baseMargin: 10, side: 'long', entryPrice: 100, symbol: 'THE', strategyKey: 'a_production_doubling', adverseLevels: 3, recoveredFraction: 0, structuralSl: 85 });
    expect(port.liquidationRiskCount).toBeGreaterThan(0);
    expect(port.liquidationRiskPct).toBeGreaterThan(0);
  });
});

describe('(C) compareDcaPortfolioStrategies', () => {
  it('невалиден вход -> null', () => {
    expect(compareDcaPortfolioStrategies({ entryPrice: null, side: 'long' })).toBeNull();
  });

  it('връща ред за всяка комбинация margin × numPositions × recoveredFraction × strategy', () => {
    const cmp = compareDcaPortfolioStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargins: [10], portfolioSizes: [1, 4] });
    const strategyCount = Object.keys(DCA_V2_STRATEGIES).length;
    expect(cmp.rows).toHaveLength(1 * 2 * 5 /* recoveredFractions */ * strategyCount);
  });
});

describe('(D) /dca-portfolio-compare ендпойнт', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/dca-portfolio-compare${qs}`), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('?entryPrice=100&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('липсващ entryPrice/side -> 400', async () => {
    expect((await call('?token=tok&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(400);
  });
  it('връща sweep таблицата, приема персонализирани portfolioSizes/totalCapitalPool', async () => {
    const res = await call('?token=tok&entryPrice=100&side=long&symbol=THEUSDT&portfolioSizes=1,4&totalCapitalPool=500', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows.length).toBeGreaterThan(0);
    expect(body.rows[0].portfolio).toBeTruthy();
  });
});
