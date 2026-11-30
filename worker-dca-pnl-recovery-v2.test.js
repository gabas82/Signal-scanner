// DCA PnL-RECOVERY COMPARISON FRAMEWORK v2 (2026-11-30, надграждане на v284
// DCA Capital Recovery Strategy по изричната директива на собственика).
// Покрива:
// (A) computeRoiTriggerPrice - "-40% ROI при текущия ливъридж" спрямо
//     ПОДАДЕНАТА средна (ВХОД->DCA1 И всяко следващо ниво).
// (B) Четирите DCA_V2_STRATEGIES размер-функции - поотделно.
// (C) simulateDcaPnlRecovery - пълна симулация + частично затваряне 50%.
// (D) compareDcaPnlRecoveryStrategies - сравнителната таблица.
// (E) /dca-pnl-recovery-compare ендпойнт.
import { describe, it, expect } from 'vitest';
import {
  computeRoiTriggerPrice, simulateDcaPnlRecovery, compareDcaPnlRecoveryStrategies,
  DCA_V2_STRATEGIES, DCA2_ROI_TRIGGER_PCT,
} from './worker/worker.js';
import worker from './worker/worker.js';

describe('(A) computeRoiTriggerPrice', () => {
  it('LONG, entry=100, leverage=3, roi=40% -> 86.6667 (точно числото от директивата)', () => {
    expect(computeRoiTriggerPrice(100, 'long', 3, 40)).toBeCloseTo(86.66667, 4);
  });
  it('SHORT - симетрично нагоре', () => {
    expect(computeRoiTriggerPrice(100, 'short', 3, 40)).toBeCloseTo(113.33333, 4);
  });
  it('невалиден вход -> null', () => {
    expect(computeRoiTriggerPrice(0, 'long', 3, 40)).toBeNull();
    expect(computeRoiTriggerPrice(100, 'long', 0, 40)).toBeNull();
    expect(computeRoiTriggerPrice(100, 'long', 3, 0)).toBeNull();
  });
  it('приложено спрямо ПРОИЗВОЛНА (не само оригинална) средна - "DCA2/DCA3 мат. оптимизирани"', () => {
    expect(computeRoiTriggerPrice(91, 'long', 3, 40)).toBeCloseTo(91 * (1 - 40 / 3 / 100), 5);
  });
});

describe('(B) DCA_V2_STRATEGIES размер-функции', () => {
  it('a_production_doubling - 2x/4x/8x margin, огледално на calcDCALevels', () => {
    const fn = DCA_V2_STRATEGIES.a_production_doubling;
    expect(fn({ level: 1, baseMargin: 10 })).toBe(20);
    expect(fn({ level: 2, baseMargin: 10 })).toBe(40);
    expect(fn({ level: 3, baseMargin: 10 })).toBe(80);
  });

  it('b1/b2/b3 - фиксирани дялове от общ бюджет (ВХОД=10% дял)', () => {
    const b1 = DCA_V2_STRATEGIES.b1_10_45_25_20;
    // total = baseMargin/0.10 = 100; DCA1=45,DCA2=25,DCA3=20
    expect(b1({ level: 1, baseMargin: 10 })).toBeCloseTo(45, 5);
    expect(b1({ level: 2, baseMargin: 10 })).toBeCloseTo(25, 5);
    expect(b1({ level: 3, baseMargin: 10 })).toBeCloseTo(20, 5);
    const b3 = DCA_V2_STRATEGIES.b3_10_60_20_10;
    expect(b3({ level: 1, baseMargin: 10 })).toBeCloseTo(60, 5);
  });

  it('c_fixed_bounce_recovery - решава addMargin за точен target bounce%', () => {
    const fn = DCA_V2_STRATEGIES.c_fixed_bounce_recovery;
    const addMargin = fn({
      level: 1, prevAvg: 100, prevTotalMargin: 10, prevTotalQty: 0.3, triggerPrice: 86.66667,
      leverage: 3, side: 'long', targetBouncePctByLevel: [5, 5, 5],
    });
    expect(addMargin).toBeGreaterThan(0);
  });

  it('d_capped_combined - ограничава C с общ бюджет, връща null при изчерпан бюджет', () => {
    const fn = DCA_V2_STRATEGIES.d_capped_combined;
    const ctx = { level: 1, baseMargin: 10, prevAvg: 100, prevTotalMargin: 10, prevTotalQty: 0.3, triggerPrice: 86.66667, leverage: 3, side: 'long', targetBouncePctByLevel: [5, 5, 5], totalBudgetMult: 10 };
    const capped = fn(ctx);
    expect(capped).toBeGreaterThan(0);
    expect(capped).toBeLessThanOrEqual(fn === null ? Infinity : DCA_V2_STRATEGIES.c_fixed_bounce_recovery(ctx) + 1e-6);
    // бюджетът вече изчерпан -> null
    expect(fn({ ...ctx, prevTotalMargin: 100 })).toBeNull();
  });
});

describe('(C) simulateDcaPnlRecovery', () => {
  it('невалиден вход -> null', () => {
    expect(simulateDcaPnlRecovery({ entryPrice: 0, side: 'long', baseMargin: 10, strategyKey: 'a_production_doubling' })).toBeNull();
    expect(simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', baseMargin: 10, strategyKey: 'no_such_strategy' })).toBeNull();
  });

  it('ВХОД нивото използва точно baseMargin, notional=margin*leverage', () => {
    const sim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 1 });
    expect(sim.levels[0].addMargin).toBe(10);
    expect(sim.levels[0].avgPrice).toBe(100);
  });

  it('trigger на DCA1 е точно -40% ROI@3x спрямо ВХОДНАТА цена (прво ниво = спрямо оригинала)', () => {
    const sim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 1 });
    expect(sim.levels[1].triggerPrice).toBeCloseTo(86.66667, 4);
  });

  it('strategyKey=c_fixed_bounce_recovery постига ТОЧНО targetBouncePctByLevel[0] bounce на DCA1', () => {
    const sim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'c_fixed_bounce_recovery', targetBouncePctByLevel: [5, 5, 5], recoverThroughLevel: 1 });
    expect(sim.levels[1].requiredBouncePct).toBeCloseTo(5, 4);
  });

  it('частично затваряне 50% - closedQty+remainingQty = totalQty, freedMargin пропорционален', () => {
    const sim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 1 });
    const last = sim.levels[sim.levels.length - 1];
    const totalQtyBefore = last.totalMargin * 3 / last.avgPrice;
    expect(sim.recovery.closedQty).toBeCloseTo(totalQtyBefore / 2, 5);
    expect(sim.recovery.remainingQty).toBeCloseTo(totalQtyBefore / 2, 5);
    expect(sim.recovery.freedMargin).toBeCloseTo(last.totalMargin / 2, 5);
    expect(sim.recovery.remainingMargin).toBeCloseTo(last.totalMargin / 2, 5);
  });

  it('recoverPrice е НАД avgPrice за LONG (положителен PnL), ПОД за SHORT', () => {
    const longSim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 1 });
    expect(longSim.recovery.recoverPrice).toBeGreaterThan(longSim.levels[1].avgPrice);
    const shortSim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'short', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 1 });
    expect(shortSim.recovery.recoverPrice).toBeLessThan(shortSim.levels[1].avgPrice);
  });

  it('realizedPnl е положителен след възстановяване (определението "положителен PnL")', () => {
    const sim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 1 });
    expect(sim.recovery.realizedPnl).toBeGreaterThan(0);
  });

  it('recoverThroughLevel=2/3 - DCA2/DCA3 се задействат БЕЗ междинен отскок, trigger спрямо НОВАТА средна', () => {
    const sim2 = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 2 });
    expect(sim2.levels).toHaveLength(3); // ВХОД + DCA1 + DCA2
    expect(sim2.levels[2].triggerPrice).toBeCloseTo(computeRoiTriggerPrice(sim2.levels[1].avgPrice, 'long', 3, DCA2_ROI_TRIGGER_PCT), 5);
    expect(sim2.recovery).toBeTruthy(); // възстановяване СЛЕД DCA2, директно
  });

  it('безопасност - ниво отвъд structuralSl -> frozen, НЕ продължава, recovery=null', () => {
    const sim = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'a_production_doubling', recoverThroughLevel: 1, structuralSl: 90 });
    expect(sim.frozen).toBe(true);
    expect(sim.levels[1].applicable).toBe(false);
    expect(sim.levels[1].reason).toBe('beyond_structural_sl');
    expect(sim.recovery).toBeNull();
  });

  it('d_capped_combined - при изчерпан бюджет на по-ниско ниво -> frozen, c_fixed_bounce_recovery продължава неограничено', () => {
    const d = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'd_capped_combined', targetBouncePctByLevel: [5, 5, 5], recoverThroughLevel: 3, totalBudgetMult: 10 });
    const c = simulateDcaPnlRecovery({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargin: 10, strategyKey: 'c_fixed_bounce_recovery', targetBouncePctByLevel: [5, 5, 5], recoverThroughLevel: 3 });
    const dLast = d.levels[d.levels.length - 1], cLast = c.levels[c.levels.length - 1];
    expect(dLast.totalMargin).toBeLessThanOrEqual(100 + 1e-6); // капнато на бюджета (margin*10)
    expect(cLast.totalMargin).toBeGreaterThan(dLast.totalMargin); // C неограничено надхвърля бюджета на D
  });
});

describe('(D) compareDcaPnlRecoveryStrategies', () => {
  it('невалиден вход -> null', () => {
    expect(compareDcaPnlRecoveryStrategies({ entryPrice: null, side: 'long' })).toBeNull();
  });

  it('връща ред за всяка комбинация margin × recoverThroughLevel × strategy', () => {
    const cmp = compareDcaPnlRecoveryStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargins: [5, 10] });
    const strategyCount = Object.keys(DCA_V2_STRATEGIES).length;
    expect(cmp.rows).toHaveLength(2 /* margins */ * 3 /* recoverThroughLevel */ * strategyCount);
  });

  it('margin=5 дава точно наполовина по-малки абсолютни суми от margin=10 при идентична стратегия/ниво (линейно мащабиране)', () => {
    const cmp = compareDcaPnlRecoveryStrategies({ entryPrice: 100, side: 'long', symbol: 'THE', baseMargins: [5, 10] });
    const row5 = cmp.rows.find(r => r.baseMargin === 5 && r.recoverThroughLevel === 1 && r.strategyKey === 'a_production_doubling');
    const row10 = cmp.rows.find(r => r.baseMargin === 10 && r.recoverThroughLevel === 1 && r.strategyKey === 'a_production_doubling');
    expect(row5.sim.recovery.freedMargin * 2).toBeCloseTo(row10.sim.recovery.freedMargin, 5);
  });
});

describe('(E) /dca-pnl-recovery-compare ендпойнт', () => {
  const call = (qs, env) => worker.fetch(new Request(`https://w.mock/dca-pnl-recovery-compare${qs}`), env, { waitUntil() {} });
  it('без/грешен token -> 401', async () => {
    expect((await call('?entryPrice=100&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(401);
  });
  it('липсващ entryPrice/side -> 400', async () => {
    expect((await call('?token=tok&side=long', { TELEMETRY_TOKEN: 'tok' })).status).toBe(400);
  });
  it('връща сравнителната таблица', async () => {
    const res = await call('?token=tok&entryPrice=100&side=long&symbol=THEUSDT', { TELEMETRY_TOKEN: 'tok' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows.length).toBeGreaterThan(0);
    expect(body.rows[0].sim).toBeTruthy();
  });
});
