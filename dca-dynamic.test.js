// DYNAMIC DCA ENGINE - независими unit/regression тестове (задача "DYNAMIC DCA ENGINE /
// SIGNAL-SCANNER"). Старият calcDCALevels/calcLiquidationPrice/getMaintenanceRate
// (signal-logic.js) се ползват тук САМО като сравнителен контрол - не се променят.
import { describe, it, expect } from 'vitest';
import {
  calcQaddFromTarget, calcDynamicDcaTarget, recalcDcaPositionFromFills,
  calcNetZeroAndTargetPct, calcDynamicProfitLockSL, buildDynamicDcaPlan,
  compareOldVsNewDcaModels,
} from './dca-dynamic.js';
import {
  calcDCALevels, calcLiquidationPrice, getMaintenanceRate, DCA_ENTRY, DCA_LEVERAGE,
} from './signal-logic.js';

describe('(1) calcQaddFromTarget - точната формула на собственика Qadd = Q*(A-T)/(T-P)', () => {
  it('LONG - ръчно пресметнат контролен пример', () => {
    // Q=100, A=10 (avg), P=8 (add цена, под средната), искаме T=9 (нова средна между 8 и 10)
    const qAdd = calcQaddFromTarget({ Q: 100, A: 10, T: 9, P: 8 });
    // проверка чрез директна дефиниция на нова средна: (Q*A + qAdd*P)/(Q+qAdd) === T
    const newAvg = (100 * 10 + qAdd * 8) / (100 + qAdd);
    expect(newAvg).toBeCloseTo(9, 9);
    expect(qAdd).toBeCloseTo(100, 6); // решение по формулата: 100*(10-9)/(9-8)=100
  });
  it('SHORT - огледален пример (P над средната, T между A и P)', () => {
    const qAdd = calcQaddFromTarget({ Q: 100, A: 10, T: 11, P: 12 });
    const newAvg = (100 * 10 + qAdd * 12) / (100 + qAdd);
    expect(newAvg).toBeCloseTo(11, 9);
  });
  it('невалидно T (извън интервала между A и P) -> null, не фабрикувано число', () => {
    expect(calcQaddFromTarget({ Q: 100, A: 10, T: 10.5, P: 8 })).toBeNull(); // T>A за LONG - безсмислено
    expect(calcQaddFromTarget({ Q: 100, A: 10, T: 7, P: 8 })).toBeNull(); // T<P за LONG - безсмислено
  });
  it('невалидни/липсващи входове -> null', () => {
    expect(calcQaddFromTarget({ Q: 0, A: 10, T: 9, P: 8 })).toBeNull();
    expect(calcQaddFromTarget({ Q: 100, A: 10, T: 9, P: 9 })).toBeNull(); // P===T
  });
  it('съвпада с алгебричната идентичност на СЪЩЕСТВУВАЩАТА 2026-11-30 closed-form формула (addAmount$=Qadd*P)', () => {
    const Q = 70 / 9.3, A = 9.3, P = 8.5, T = 9.0;
    const qAdd = calcQaddFromTarget({ Q, A, T, P });
    const addAmountDollarsViaOldFormula = (Q * A - T * Q) / (T / P - 1); // същата форма като buildCapitalRecoveryDcaLadder
    expect(qAdd * P).toBeCloseTo(addAmountDollarsViaOldFormula, 6);
  });
});

describe('(2) calcDynamicDcaTarget - динамично T от структура/ATR, WAIT при липса', () => {
  it('предпочита реално структурно ниво пред ATR, ако е в полза на позицията', () => {
    const t = calcDynamicDcaTarget({ side: 'long', level: 1, addPrice: 100, atr: 5, nearestStructureLevel: 108 });
    expect(t.source).toBe('structure');
    expect(t.targetAvgPrice).toBe(108);
  });
  it('игнорира структурно ниво, което НЕ е в полза на позицията (зад гърба), пада към ATR', () => {
    const t = calcDynamicDcaTarget({ side: 'long', level: 1, addPrice: 100, atr: 5, nearestStructureLevel: 95 });
    expect(t.source).toBe('atr');
  });
  it('без ATR и без валидна структура -> null (WAIT нагоре по веригата, не предположение)', () => {
    expect(calcDynamicDcaTarget({ side: 'long', level: 1, addPrice: 100, atr: null, nearestStructureLevel: null })).toBeNull();
  });
  it('по-дълбоките нива искат по-малък ATR множител (намаляваща прогресия)', () => {
    const t1 = calcDynamicDcaTarget({ side: 'long', level: 1, addPrice: 100, atr: 2 });
    const t5 = calcDynamicDcaTarget({ side: 'long', level: 5, addPrice: 100, atr: 2 });
    expect(t5.bouncePct).toBeLessThan(t1.bouncePct);
  });
});

describe('(3) recalcDcaPositionFromFills - преизчисление по РЕАЛЕН fill, вкл. частично изпълнение', () => {
  it('единичен пълен fill', () => {
    const r = recalcDcaPositionFromFills([{ price: 100, qty: 1, marginUsd: 33.333333 }]);
    expect(r.avgPrice).toBeCloseTo(100, 6);
    expect(r.impliedLeverage).toBeCloseTo(3, 4);
  });
  it('два fill-а с РАЗЛИЧНИ действителни цени/количества (частично изпълнение на второто ниво)', () => {
    // план искаше qty=50 @ 90, но реално само 30 са се изпълнили (частичен fill) @ 90.2
    const r = recalcDcaPositionFromFills([
      { price: 100, qty: 10, marginUsd: 333.33 },
      { price: 90.2, qty: 30, marginUsd: 902 },
    ]);
    const expectedAvg = (100 * 10 + 90.2 * 30) / 40;
    expect(r.avgPrice).toBeCloseTo(expectedAvg, 6);
    expect(r.totalQty).toBeCloseTo(40, 9);
  });
  it('невалиден fill (нулево количество) -> null, не тихо пропускане', () => {
    expect(recalcDcaPositionFromFills([{ price: 100, qty: 0, marginUsd: 10 }])).toBeNull();
  });
});

describe('(4) calcNetZeroAndTargetPct - % до нетна нула и нетна +1% върху общия марж', () => {
  it('LONG - по-висока цена е нужна и за двете, нетната нула > входа заради такси', () => {
    const r = calcNetZeroAndTargetPct({ side: 'long', avgPrice: 100, totalQty: 3, totalMarginUsd: 100, feePct: 0.05, fundingAccruedUsd: 0 });
    expect(r.netZeroPrice).toBeGreaterThan(100);
    expect(r.netTargetPrice).toBeGreaterThan(r.netZeroPrice);
    expect(r.costsUsd).toBeCloseTo(100 * 3 * 0.0005 * 2, 6);
  });
  it('SHORT - огледално, по-ниска цена', () => {
    const r = calcNetZeroAndTargetPct({ side: 'short', avgPrice: 100, totalQty: 3, totalMarginUsd: 100, feePct: 0.05, fundingAccruedUsd: 0 });
    expect(r.netZeroPrice).toBeLessThan(100);
    expect(r.netTargetPrice).toBeLessThan(r.netZeroPrice);
  });
  it('натрупан funding срещу позицията увеличава нужния % до нетна нула', () => {
    const noFunding = calcNetZeroAndTargetPct({ side: 'long', avgPrice: 100, totalQty: 3, totalMarginUsd: 100, feePct: 0.05, fundingAccruedUsd: 0 });
    const withFunding = calcNetZeroAndTargetPct({ side: 'long', avgPrice: 100, totalQty: 3, totalMarginUsd: 100, feePct: 0.05, fundingAccruedUsd: 5 });
    expect(withFunding.netZeroPct).toBeGreaterThan(noFunding.netZeroPct);
  });
});

describe('(5) calcDynamicProfitLockSL - динамичен net-lock SL, от ТРЕТИЯ ОБЩ вход нататък (ВХОД+2 добавяния = level 2 тук)', () => {
  // ВНИМАНИЕ - `level` брои ДОПЪЛНИТЕЛНИТЕ входове (ВХОД=level 0, DCA1=level 1, DCA2=level 2).
  // "Третият ОБЩ вход" (директивата) = ВХОД+DCA1+DCA2 = level 2, НЕ level 3. Поправен off-by-one
  // от независимата ревизия на собственика (2027-01-01) - преди тази поправка profit-lock никога
  // не се задействаше при точно 2 добавяния (реален KOMA SHORT walk-forward случай).
  it('level<2 -> null, не се активира преждевременно (само 1 добавяне - 2-ри общ вход)', () => {
    expect(calcDynamicProfitLockSL({ side: 'long', level: 1, avgPrice: 100, totalQty: 3, totalMarginUsd: 100, feePct: 0.05, fundingAccruedUsd: 0 })).toBeNull();
  });
  it('level>=2 LONG (3-ти общ вход) - SL е НАД нетната нула (заключва нетна печалба, не просто breakeven)', () => {
    const r = calcDynamicProfitLockSL({ side: 'long', level: 2, avgPrice: 100, totalQty: 3, totalMarginUsd: 100, feePct: 0.05, fundingAccruedUsd: 0 });
    expect(r.slPrice).toBeGreaterThan(r.basedOnNetZeroPrice);
  });
  it('level>=2 SHORT (3-ти общ вход) - SL е ПОД нетната нула', () => {
    const r = calcDynamicProfitLockSL({ side: 'short', level: 2, avgPrice: 100, totalQty: 3, totalMarginUsd: 100, feePct: 0.05, fundingAccruedUsd: 0 });
    expect(r.slPrice).toBeLessThan(r.basedOnNetZeroPrice);
  });
});

// ═══ (6) ЗАДЪЛЖИТЕЛЕН РЕГРЕСИОНЕН ТЕСТ - KOMA (директива на собственика) ═══════════
// Независимо възпроизведени числа от СТАРИЯ фиксиран модел (потвърдени в техническия
// анализ): LONG ликвидация след DCA2=0.006294, планувано DCA3 ниво=0.005337 (ОТВЪД
// ликвидацията); SHORT ликвидация след DCA2=0.023175, DCA3=0.025865 (огледално отвъд).
// Implied entry price (обратно решен от дадените числа): ≈0.013684957 (minor tier, MR=1%).
describe('(6) KOMA регресия - стар модел потвърден дефект vs нов модел предотвратява добавяне отвъд ликвидация', () => {
  const KOMA_ENTRY = 0.013684957;
  const KOMA_SYMBOL = 'KOMA'; // не е в MAJOR/SEMI_MAJOR списъците -> MINOR tier (1.0%), каквото беше и в анализа

  it('КОНТРОЛ LONG - старият calcDCALevels възпроизвежда точно подадените от собственика числа', () => {
    const steps = calcDCALevels(KOMA_ENTRY, 'long', KOMA_SYMBOL);
    const dca2 = steps.find(s => s.label === 'DCA 2');
    const dca3 = steps.find(s => s.label.startsWith('DCA 3'));
    expect(dca2.liqPrice).toBeCloseTo(0.006294, 5);
    expect(dca3.levelPrice).toBeCloseTo(0.005337, 5);
    // Потвърждение на самия дефект: планираното DCA3 ниво е ПОД (зад) ликвидацията след DCA2.
    expect(dca3.levelPrice).toBeLessThan(dca2.liqPrice);
  });

  it('КОНТРОЛ SHORT - огледално потвърждение', () => {
    const steps = calcDCALevels(KOMA_ENTRY, 'short', KOMA_SYMBOL);
    const dca2 = steps.find(s => s.label === 'DCA 2');
    const dca3 = steps.find(s => s.label.startsWith('DCA 3'));
    expect(dca2.liqPrice).toBeCloseTo(0.023175, 5);
    expect(dca3.levelPrice).toBeCloseTo(0.025865, 5);
    expect(dca3.levelPrice).toBeGreaterThan(dca2.liqPrice);
  });

  it('НОВИЯТ модел: подаден СЪЩИЯТ DCA3 ниво (отвъд ликвидацията) -> WAIT, НЕ добавя позиция (LONG)', () => {
    const maintenanceRate = getMaintenanceRate(KOMA_SYMBOL);
    const plan = buildDynamicDcaPlan({
      symbol: KOMA_SYMBOL, side: 'long', entryPrice: KOMA_ENTRY,
      // Бюджетът тук е нарочно голям (изолираме САМО ликвидационния guard от бюджетния -
      // последният е отделно покрит в секция 7) - нивата 1/2 ползват тесни, близки реални
      // структурни цели (малък нужен bounce%, евтина добавка), за да стигнем чисто до ниво 3.
      initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE, maxTotalBudgetUsd: 100000, maxLossUsd: null,
      maxAdditionalEntries: 3, structuralSl: KOMA_ENTRY * 0.5,
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: KOMA_ENTRY, executionBufferPct: 50,
      levelInputs: [
        { addPrice: KOMA_ENTRY * 0.76, nearestStructureLevel: KOMA_ENTRY * 0.77 },
        { addPrice: KOMA_ENTRY * 0.60, nearestStructureLevel: KOMA_ENTRY * 0.605 },
        { addPrice: 0.005337, nearestStructureLevel: KOMA_ENTRY * 0.505 }, // точно старото DCA3 ниво - отвъд ликвидацията
      ],
    });
    const dca3Step = plan.steps.find(s => s.step === 3);
    expect(dca3Step.action).toBe('WAIT');
    expect(dca3Step.reason).toBe('beyond_current_liquidation');
    void maintenanceRate;
  });

  it('НОВИЯТ модел: СЪЩОТО за SHORT посоката', () => {
    const plan = buildDynamicDcaPlan({
      symbol: KOMA_SYMBOL, side: 'short', entryPrice: KOMA_ENTRY,
      initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE, maxTotalBudgetUsd: 100000, maxLossUsd: null,
      maxAdditionalEntries: 3, structuralSl: KOMA_ENTRY * 2,
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: KOMA_ENTRY, executionBufferPct: 50,
      levelInputs: [
        { addPrice: KOMA_ENTRY * 1.24, nearestStructureLevel: KOMA_ENTRY * 1.23 },
        { addPrice: KOMA_ENTRY * 1.40, nearestStructureLevel: KOMA_ENTRY * 1.39 },
        { addPrice: 0.025865, nearestStructureLevel: KOMA_ENTRY * 1.90 }, // старото DCA3 ниво - отвъд ликвидацията
      ],
    });
    const dca3Step = plan.steps.find(s => s.step === 3);
    expect(dca3Step.action).toBe('WAIT');
    expect(dca3Step.reason).toBe('beyond_current_liquidation');
  });

  it('LIMIT ORDER роля - старият safeOrder (liq*1.02/0.98) също пада ОТВЪД реалната ликвидация за DCA3 в KOMA случая (потвърждава, че дори защитният буфер не спасява нивото)', () => {
    const steps = calcDCALevels(KOMA_ENTRY, 'long', KOMA_SYMBOL);
    const dca2 = steps.find(s => s.label === 'DCA 2');
    const dca3 = steps.find(s => s.label.startsWith('DCA 3'));
    // safeOrder на DCA2 е 2% НАД неговата собствена ликвидация - но DCA3 нивото пада под САМАТА ликвидация, камо ли под safeOrder-а.
    expect(dca3.levelPrice).toBeLessThan(dca2.safeOrder);
  });
});

// ═══ (7) Сравнение старо срещу ново на ЕДНАКЪВ исторически сценарий ══════════════════
describe('(7) Сравнение: старият фиксиран модел срещу новия динамичен модел', () => {
  // Синтетичен, но ЯСНО флагиран контролиран сценарий (не реален historical fetch тук -
  // реалният walk-forward вече съществува в runDcaHistoricalWalkForward/worker.js и се
  // ползва непроменен за реални исторически епизоди; тук сравняваме МОДЕЛИТЕ директно
  // на едни и същи trigger цени, вместо да дублираме fetch инфраструктурата).
  it('на плавен спад (структура присъства) - новият модел изисква ПО-МАЛКО нужно възстановяване на ниво 2, защото target се извежда от реално структурно ниво, не фиксиран %', () => {
    const entry = 100, side = 'long', symbol = 'THE';
    const old = calcDCALevels(entry, side, symbol);
    const oldDca2 = old.find(s => s.label === 'DCA 2');
    const oldRequiredBouncePct = (oldDca2.avgPrice / oldDca2.levelPrice - 1) * 100;

    const plan = buildDynamicDcaPlan({
      symbol, side, entryPrice: entry, initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE,
      maxTotalBudgetUsd: 150, maxLossUsd: null, maxAdditionalEntries: 2, structuralSl: entry * 0.3,
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: entry, executionBufferPct: 50,
      levelInputs: [
        { addPrice: entry * 0.76, atr: entry * 0.03, nearestStructureLevel: null },
        { addPrice: entry * 0.60, atr: entry * 0.03, nearestStructureLevel: entry * 0.64 }, // реално структурно ниво близо над add цената
      ],
    });
    const newDca2 = plan.steps.find(s => s.step === 2);
    expect(newDca2.action).toBe('OK');
    const newRequiredBouncePct = (newDca2.avgPrice / newDca2.addPrice - 1) * 100;
    expect(newRequiredBouncePct).toBeLessThan(oldRequiredBouncePct);
  });

  it('при пазарен срив (marketCrashed) - новият модел връща WAIT на цялото ниво, старият модел слепешката строи DCA2/DCA3', () => {
    const entry = 100, side = 'long', symbol = 'THE';
    const old = calcDCALevels(entry, side, symbol); // старият НЯМА понятие за "пазарен срив" - винаги строи и трите нива
    expect(old.length).toBe(4); // ВХОД + 3 нива, безусловно

    const plan = buildDynamicDcaPlan({
      symbol, side, entryPrice: entry, initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE,
      maxTotalBudgetUsd: 150, maxLossUsd: null, maxAdditionalEntries: 2, structuralSl: entry * 0.3,
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: entry, executionBufferPct: 50,
      levelInputs: [
        { addPrice: entry * 0.76, marketCrashed: true },
      ],
    });
    expect(plan.steps.find(s => s.step === 1).action).toBe('WAIT');
    expect(plan.steps.find(s => s.step === 1).reason).toBe('market_crashed');
    expect(plan.steps.find(s => s.step === 2).action).toBe('WAIT');
    expect(plan.steps.find(s => s.step === 2).reason).toBe('frozen_after_previous_wait');
  });

  it('недостатъчен бюджет -> WAIT, НЕ смалена добавка (никога не "вместваме насила")', () => {
    const entry = 100, side = 'long', symbol = 'THE';
    const plan = buildDynamicDcaPlan({
      symbol, side, entryPrice: entry, initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE,
      maxTotalBudgetUsd: 15, maxLossUsd: null, maxAdditionalEntries: 1, structuralSl: entry * 0.3, // бюджет е почти изчерпан от входа
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: entry, executionBufferPct: 50,
      levelInputs: [{ addPrice: entry * 0.76, atr: entry * 0.03 }],
    });
    const step1 = plan.steps.find(s => s.step === 1);
    expect(step1.action).toBe('WAIT');
    expect(step1.reason).toBe('insufficient_remaining_budget');
  });

  it('липсващ жив параметър (markPrice) -> WAIT на ЦЕЛИЯ план, не предположение', () => {
    const plan = buildDynamicDcaPlan({
      symbol: 'THE', side: 'long', entryPrice: 100, initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE,
      maxTotalBudgetUsd: 150, maxLossUsd: null, maxAdditionalEntries: 1, structuralSl: 30,
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: null, executionBufferPct: 50,
      levelInputs: [{ addPrice: 76, atr: 3 }],
    });
    expect(plan.action).toBe('WAIT');
    expect(plan.reason).toBe('missing_param:markPrice');
  });

  it('никога не увеличава допустимата загуба - maxLossUsd строго спазен дори ако формулата иска повече', () => {
    const entry = 100, side = 'long', symbol = 'THE';
    const plan = buildDynamicDcaPlan({
      symbol, side, entryPrice: entry, initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE,
      maxTotalBudgetUsd: 150, maxLossUsd: 1, maxAdditionalEntries: 1, structuralSl: entry * 0.3,
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: entry, executionBufferPct: 50,
      levelInputs: [{ addPrice: entry * 0.76, atr: entry * 0.03 }],
    });
    const step1 = plan.steps.find(s => s.step === 1);
    expect(step1.action).toBe('WAIT');
    expect(step1.reason).toBe('would_exceed_max_loss');
  });
});

// ═══ (9) compareOldVsNewDcaModels - пряко сравнение на ЕДНАКЪВ сценарий (т.7) ═══════
describe('(9) compareOldVsNewDcaModels - стар срещу нов на KOMA сценария', () => {
  const KOMA_ENTRY = 0.013684957;
  const commonLevelInputs = [
    { addPrice: KOMA_ENTRY * 0.76, nearestStructureLevel: KOMA_ENTRY * 0.77 },
    { addPrice: KOMA_ENTRY * 0.60, nearestStructureLevel: KOMA_ENTRY * 0.605 },
    { addPrice: 0.005337, nearestStructureLevel: KOMA_ENTRY * 0.505 }, // точно старото DCA3 ниво - отвъд ликвидацията
  ];

  it('старият модел стига до реална ликвидация на ниво 3 (цялостна загуба на ангажирания марж); новият отказва точно това ниво', () => {
    const r = compareOldVsNewDcaModels({
      symbol: 'KOMA', side: 'long', entryPrice: KOMA_ENTRY, recoverPrice: KOMA_ENTRY * 0.9, structuralSl: KOMA_ENTRY * 0.5,
      initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE, maxTotalBudgetUsd: 100000, maxLossUsd: null, maxAdditionalEntries: 3,
      getMaintenanceRate, calcLiquidationPrice, calcDCALevelsFn: calcDCALevels,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: KOMA_ENTRY, executionBufferPct: 50,
      levelInputs: commonLevelInputs,
    });
    // Старият модел: "ликвидация" на ниво 3 - целият марж на последното ДОСТИЖИМО ниво (DCA2, $70) е загубен.
    expect(r.old.liquidatedAtLevel).toBe(3);
    expect(r.old.netResult).toBeCloseTo(-70, 6);
    // Новият модел: изрично отказва точно това ниво - не влиза в ликвидацията.
    expect(r.dynamic.refusedSteps).toContainEqual({ step: 3, reason: 'beyond_current_liquidation' });
    expect(r.dynamic.liquidatedAtLevel).toBeNull();
    // Нетният резултат на новия модел (позицията НЕ е ликвидирана) е по-добър от пълната загуба на стария.
    expect(r.dynamic.netResult).toBeGreaterThan(r.old.netResult);
  });

  it('при РЕАЛИСТИЧЕН таван на бюджета ($150) новият модел НИКОГА не надхвърля бюджета, докато старият достига него безусловно дори в ликвидационния сценарий', () => {
    const r = compareOldVsNewDcaModels({
      symbol: 'KOMA', side: 'long', entryPrice: KOMA_ENTRY, recoverPrice: KOMA_ENTRY * 0.9, structuralSl: KOMA_ENTRY * 0.5,
      initialMarginUsd: DCA_ENTRY, leverage: DCA_LEVERAGE, maxTotalBudgetUsd: 150, maxLossUsd: null, maxAdditionalEntries: 3,
      getMaintenanceRate, calcLiquidationPrice, calcDCALevelsFn: calcDCALevels,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: KOMA_ENTRY, executionBufferPct: 50,
      levelInputs: commonLevelInputs,
    });
    expect(r.old.capitalUsed).toBeLessThanOrEqual(150); // старият модел Е проектиран да спре на $150 общо
    expect(r.old.liquidatedAtLevel).toBe(3); // но въпреки това достига ниво, отвъд собствената си ликвидация
    expect(r.dynamic.capitalUsed).toBeLessThanOrEqual(150);
    // Новият модел спира (WAIT) много по-рано тук - реалистичният Qadd за исканата структурна цел
    // изисква повече капитал, отколкото малкия $150 таван позволява - честно flag-нато, не насилено вместено.
    expect(r.dynamic.refusedSteps.length).toBeGreaterThan(0);
  });
});

describe('(8) Параметризация - НЕ фиксирани 10/150/3x, малка сметка без автоматичен 150 таван', () => {
  it('начален марж 5 USDT, бюджет 30 USDT - планът никога не приема добавка, надхвърляща 30', () => {
    const entry = 100, side = 'long', symbol = 'THE';
    const plan = buildDynamicDcaPlan({
      symbol, side, entryPrice: entry, initialMarginUsd: 5, leverage: 5, maxTotalBudgetUsd: 30, maxLossUsd: null,
      maxAdditionalEntries: 5, structuralSl: entry * 0.5,
      getMaintenanceRate, calcLiquidationPrice,
      feePct: 0.05, fundingRatePctPerFundingPeriod: 0, markPrice: entry, executionBufferPct: 50,
      levelInputs: [
        { addPrice: 90, atr: 3 }, { addPrice: 80, atr: 3 }, { addPrice: 70, atr: 3 }, { addPrice: 60, atr: 3 }, { addPrice: 50, atr: 3 },
      ],
    });
    expect(plan.initialMarginUsd).toBe(5);
    expect(plan.maxTotalBudgetUsd).toBe(30);
    for (const s of plan.steps) {
      expect(s.totalMarginUsd == null || s.totalMarginUsd <= 30 + 1e-9).toBe(true);
    }
  });
});
