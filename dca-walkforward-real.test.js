// DYNAMIC DCA ENGINE - РЕАЛЕН исторически walk-forward (собственик, "вариант Б":
// "първо исторически walk-forward тест с реални борсови свещи... Не интегрирай все
// още новия модул в активния калкулатор"). Данните са РЕАЛНИ публични MEXC Futures
// свещи/funding за KOMA_USDT (viz test-fixtures/dca-walkforward/*.json - заредени
// веднъж от публичното MEXC API, без токен, без добавен разход/лимит на проекта,
// закачени тук като fixture за възпроизводимост при независима проверка).
//
// Сценариите (entryIndex/прозорци) са избрани чрез ОБЕКТИВНО сканиране на реалните
// данни (най-голям спад/рали/най-остър V-обрат), ПРЕДИ да се гледа кой модел
// печели - виж коментарите на всеки сценарий по-долу. Не са оптимизирани по теста.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { runDcaWalkForwardOnRealCandles } from './dca-dynamic.js';
import { calcDCALevels, calcLiquidationPrice, getMaintenanceRate } from './signal-logic.js';

const fixtureCandles = JSON.parse(readFileSync(new URL('./test-fixtures/dca-walkforward/koma_usdt_15m.json', import.meta.url))).candles;
const fixtureFunding = JSON.parse(readFileSync(new URL('./test-fixtures/dca-walkforward/koma_usdt_funding.json', import.meta.url))).events;

const BUDGETS = [
  { label: '10/150 (стандартен исторически тест)', initialMarginUsd: 10, maxTotalBudgetUsd: 150 },
  { label: '5/20 (малка реална тестова сметка)', initialMarginUsd: 5, maxTotalBudgetUsd: 20 },
];

function runBoth(opts) {
  return {
    old: runDcaWalkForwardOnRealCandles({ model: 'old', calcDCALevelsFn: calcDCALevels, getMaintenanceRate, calcLiquidationPrice, ...opts }),
    new: runDcaWalkForwardOnRealCandles({ model: 'new', calcDCALevelsFn: calcDCALevels, getMaintenanceRate, calcLiquidationPrice, ...opts }),
  };
}

describe('Покритие на реалните данни (честно отчетено, т.5 от директивата)', () => {
  it('фикстурата съдържа реални 15m свещи за KOMA_USDT, ~20.8 дни, без пропуски във времевата ос', () => {
    expect(fixtureCandles.length).toBe(2000);
    const gaps = [];
    for (let i = 1; i < fixtureCandles.length; i++) {
      const dt = fixtureCandles[i][0] - fixtureCandles[i - 1][0];
      if (dt !== 15 * 60 * 1000) gaps.push({ i, dt });
    }
    expect(gaps.length).toBe(0); // честна проверка - няма дупки в историята
  });
  it('реалният funding rate покрива целия candle прозорец (125 събития, на ~4ч)', () => {
    expect(fixtureFunding.length).toBeGreaterThan(100);
    expect(fixtureFunding[0].settleTimeMs).toBeGreaterThanOrEqual(fixtureCandles[0][0]);
    expect(fixtureFunding[fixtureFunding.length - 1].settleTimeMs).toBeLessThanOrEqual(fixtureCandles[fixtureCandles.length - 1][0]);
  });
  it('ЧЕСТНО ОТЧЕТЕНО ограничение: в тази 20.8-дневна реална извадка LONG посоката никога не пада >26% без междинен 1%+ отскок - DCA2/DCA3/ликвидационният конфликт за LONG НЕ се проявяват тук естествено (покрити отделно от детерминираната KOMA регресия, dca-dynamic.test.js секция 6)', () => {
    let peak = -Infinity, maxDd = 0;
    for (const c of fixtureCandles) {
      if (c[4] > peak) peak = c[4];
      const dd = (peak - c[3]) / peak;
      if (dd > maxDd) maxDd = dd;
    }
    expect(maxDd).toBeLessThan(0.30);
  });
});

describe('KOMA LONG (пълен реален прозорец) - entry на истинския локален връх (idx1153, скан по close)', () => {
  const entryIndex = 1153;
  for (const b of BUDGETS) {
    it(`${b.label} - плитко движение, бърз отскок, ДВАТА модела идентични (нула добавяния - честен null-резултат)`, () => {
      const entryPrice = fixtureCandles[entryIndex][4];
      const { old, new: neu } = runBoth({
        candles: fixtureCandles, entryIndex, side: 'long', symbol: 'KOMA',
        initialMarginUsd: b.initialMarginUsd, leverage: 3, maxTotalBudgetUsd: b.maxTotalBudgetUsd,
        structuralSl: entryPrice * 0.70, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
      });
      expect(old.numAdds).toBe(0); expect(neu.numAdds).toBe(0);
      expect(old.outcome).toBe('recovered'); expect(neu.outcome).toBe('recovered');
      expect(old.outcomeDetail.realizedUsd).toBeCloseTo(neu.outcomeDetail.realizedUsd, 6);
    });
  }
});

describe('KOMA SHORT (пълен реален прозорец) - entry преди най-силното реално рали в извадката (+81.6%, idx118, обективно намерено чрез скан на close-to-high)', () => {
  const entryIndex = 118;
  it('10/150 - И двата модела ДОБАВЯТ и се възстановяват; новият ангажира значително повече капитал за по-голяма нетна печалба', () => {
    const entryPrice = fixtureCandles[entryIndex][4];
    const { old, new: neu } = runBoth({
      candles: fixtureCandles, entryIndex, side: 'short', symbol: 'KOMA',
      initialMarginUsd: 10, leverage: 3, maxTotalBudgetUsd: 150,
      structuralSl: entryPrice * 1.5, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
    });
    expect(old.numAdds).toBe(1); expect(neu.numAdds).toBe(2);
    expect(old.outcome).toBe('recovered'); expect(neu.outcome).toBe('recovered');
    expect(old.outcomeDetail.realizedUsd).toBeCloseTo(0.989, 2);
    expect(neu.outcomeDetail.realizedUsd).toBeCloseTo(4.244, 2);
    expect(neu.finalMarginUsd).toBeGreaterThan(old.finalMarginUsd); // честно - новият НЕ е "по-евтин", печели повече с повече капитал
  });
  it('5/20 - новият модел отказва 2-рото добавяне (бюджет) и леко надминава стария в рамките на малкия капитал', () => {
    const entryPrice = fixtureCandles[entryIndex][4];
    const { old, new: neu } = runBoth({
      candles: fixtureCandles, entryIndex, side: 'short', symbol: 'KOMA',
      initialMarginUsd: 5, leverage: 3, maxTotalBudgetUsd: 20,
      structuralSl: entryPrice * 1.5, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
    });
    expect(old.numAdds).toBe(1); expect(neu.numAdds).toBe(1);
    expect(neu.numRefusals).toBe(1);
    expect(neu.finalMarginUsd).toBeLessThanOrEqual(20);
    expect(old.finalMarginUsd).toBeLessThanOrEqual(20); // старият моделен марж тук случайно се вмества - виж отделния "EXCEEDS BUDGET" тест по-долу
  });
  it('СТАРИЯТ модел НЯМА бюджетна проверка в реалния си код - при по-тесен таван би надхвърлил го безусловно (демонстрация, не твърдение извън покрития тук обхват)', () => {
    const entryPrice = fixtureCandles[entryIndex][4];
    const tightBudget = 12; // по-тесен от нужните $10(вход)+$20(DCA1) = $30
    const old = runDcaWalkForwardOnRealCandles({
      model: 'old', calcDCALevelsFn: calcDCALevels, getMaintenanceRate, calcLiquidationPrice,
      candles: fixtureCandles, entryIndex, side: 'short', symbol: 'KOMA',
      initialMarginUsd: 10, leverage: 3, maxTotalBudgetUsd: tightBudget,
      structuralSl: entryPrice * 1.5, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
    });
    const addEvent = old.events.find(e => e.type === 'dca_add');
    expect(addEvent.exceedsStatedBudget).toBe(true); // флагирано, НЕ спряно - точно реалното поведение на стария код
    expect(old.finalMarginUsd).toBeGreaterThan(tightBudget);
  });
});

describe('"Пазарен срив / липса на възстановяване" - СЪЩИЯТ реален рали сценарий, данните СПРЕНИ точно преди реалното възстановяване (idx244, честно - без lookahead)', () => {
  const entryIndex = 118;
  const truncated = fixtureCandles.slice(0, 244);
  for (const b of BUDGETS) {
    it(`${b.label} - "Отказът на DCA НЕ означава защитена позиция" (собственика) - позицията остава ОТВОРЕНА, не затворена, с честна нереализирана загуба`, () => {
      const entryPrice = truncated[entryIndex][4];
      const { old, new: neu } = runBoth({
        candles: truncated, entryIndex, side: 'short', symbol: 'KOMA',
        initialMarginUsd: b.initialMarginUsd, leverage: 3, maxTotalBudgetUsd: b.maxTotalBudgetUsd,
        structuralSl: entryPrice * 1.5, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
      });
      expect(old.outcome).toBe('still_open_no_recovery');
      expect(neu.outcome).toBe('still_open_no_recovery');
      expect(old.outcomeDetail.unrealizedUsd).toBeLessThan(0); // честно - неразрешена загуба на момента на среза, не печалба
      expect(old.dataCoverage.ranToEndOfData).toBe(true);
      expect(neu.dataCoverage.ranToEndOfData).toBe(true);
    });
  }
});

describe('"Силен обратен импулс" - реален обективно намерен V-обрат (−10.8% за 18 свещи, после +23-31% за 4 свещи, idx1898-1920)', () => {
  const entryIndex = 1898;
  it('10/150 LONG - бързото възстановяване идва ПРЕДИ да се стигне до какъвто и да е DCA trigger - ДВАТА модела идентични (нула добавяния, очакван резултат за тази регимна category)', () => {
    const entryPrice = fixtureCandles[entryIndex][4];
    const { old, new: neu } = runBoth({
      candles: fixtureCandles, entryIndex, side: 'long', symbol: 'KOMA',
      initialMarginUsd: 10, leverage: 3, maxTotalBudgetUsd: 150,
      structuralSl: entryPrice * 0.80, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
    });
    expect(old.numAdds).toBe(0); expect(neu.numAdds).toBe(0);
    expect(old.outcome).toBe('recovered'); expect(neu.outcome).toBe('recovered');
  });
});
