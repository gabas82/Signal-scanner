// DYNAMIC DCA ENGINE - РЕАЛЕН исторически walk-forward (собственик, "вариант Б":
// "първо исторически walk-forward тест с реални борсови свещи... Не интегрирай все
// още новия модул в активния калкулатор"). Данните са РЕАЛНИ публични MEXC Futures
// свещи/funding за KOMA_USDT (viz test-fixtures/dca-walkforward/*.json - заредени
// веднъж от публичното MEXC API, без токен, без добавен разход/лимит на проекта,
// закачени тук като fixture за възпроизводимост при независима проверка).
//
// ПОПРАВКА след независимата ревизия на собственика (2027-01-01, т.1/т.2): всеки
// structuralSl по-долу е избран да е РЕАЛИСТИЧЕН - СТРИКТНО по-близо от "голата"
// (без добавяне) ликвидационна цена при 3× (~32.33% от входа за тези сценарии,
// проверено директно с calcLiquidationPrice) - SL отвъд ликвидацията не защитава
// нищо физически и прави risk-cap сравнението безсмислено. Това не е тунинг по
// резултата - изискването SL реално да може да сработи преди принудителното
// затваряне е необходимо условие самата $ загуба да е смислена величина.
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
  it('голата (без добавяне) ликвидационна дистанция при 3× е ~32.33% за тези реални входове - SL поставен ОТВЪД нея е физически недостижим преди принудителното затваряне', () => {
    const entryPrice = fixtureCandles[118][4];
    const liq = calcLiquidationPrice(entryPrice, entryPrice, 30, 3, 'short', getMaintenanceRate('KOMA'));
    expect((liq - entryPrice) / entryPrice * 100).toBeCloseTo(32.33, 1);
  });
});

describe('Защитен SL от първия вход - максималната $ загуба НЕ расте след добавяне (собственика, т.1/т.2, поправка 2027-01-01)', () => {
  // КОРЕН НА ПРОБЛЕМА от независимата ревизия: по-рано maxLossUsd=null правеше
  // risk-cap guard-а на practice изключен в walk-forward-а - новият модел можеше да
  // ангажира неограничено растящ риск (реален случай: бюджет 5/20 -> $5.48 загуба
  // = 27.4% от сметката). Поправка: по подразбиране (без изрично подаден maxLossUsd)
  // тавана на загуба СЕГА винаги се извежда ЕДНОКРАТНО от самия вход и НЕ расте.
  const entryIndex = 118; // реално +81.6% адверсно рали срещу SHORT (намерено обективно, виж по-долу)
  for (const b of BUDGETS) {
    it(`${b.label} - реалистичен SL (вътре в голата ликвидационна граница при 3×) -> СТАРИЯТ и НОВИЯТ модел спират ИДЕНТИЧНО, с ЕДНАКВА, ограничена загуба - преди каквото и да е добавяне`, () => {
      const entryPrice = fixtureCandles[entryIndex][4];
      // SL на +20% - строго ВЪТРЕ в голата 3× ликвидация (+32.33%) - реалистичен
      // протективен SL, не просто число отвъд борсовата принудителна граница.
      const structuralSl = entryPrice * 1.20;
      const { old, new: neu } = runBoth({
        candles: fixtureCandles, entryIndex, side: 'short', symbol: 'KOMA',
        initialMarginUsd: b.initialMarginUsd, leverage: 3, maxTotalBudgetUsd: b.maxTotalBudgetUsd,
        structuralSl, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
      });
      expect(old.numAdds).toBe(0); expect(neu.numAdds).toBe(0); // SL е ПО-БЛИЗО от първия DCA trigger на двата модела
      expect(old.outcome).toBe('structural_sl_hit'); expect(neu.outcome).toBe('structural_sl_hit');
      expect(old.outcomeDetail.realizedUsd).toBeCloseTo(neu.outcomeDetail.realizedUsd, 6); // ЕДНАКЪВ резултат при еднакъв риск
      // Реализираната загуба = чиста ценова дистанция до SL + такси + funding - леко
      // НАДХВЪРЛЯ чистия ценови таван (entryMaxLossAtSlUsd не включва разходи) - 5% буфер
      // покрива точно тези реални разходи, не отваря вратичка за неконтролиран ръст.
      expect(Math.abs(old.outcomeDetail.realizedUsd)).toBeLessThan(old.entryMaxLossAtSlUsd * 1.05);
      expect(Math.abs(neu.outcomeDetail.realizedUsd)).toBeLessThan(neu.entryMaxLossAtSlUsd * 1.05);
      expect(neu.maxLossAtSlEverExceededEntryRisk).toBe(false); // guard-нат по дизайн
    });
  }
  it('ДЕМОНСТРАЦИЯ на реалния СТАР код (без risk-cap guard): при по-широк SL (нарочно, само за да стигне до добавяне) старият модел добавя сляпо и НАДХВЪРЛЯ и зададения бюджет, И собствения риск на входа - новият КОРЕКТНО отказва при същите условия', () => {
    const entryPrice = fixtureCandles[entryIndex][4];
    const structuralSl = entryPrice * 1.35; // нарочно по-широк - ЕДИНСТВЕНО за тази демонстрация на липсващ guard в стария код
    const tightBudget = 12; // по-тесен от нужните $10(вход)+$20(DCA1)=$30
    const old = runDcaWalkForwardOnRealCandles({
      model: 'old', calcDCALevelsFn: calcDCALevels, getMaintenanceRate, calcLiquidationPrice,
      candles: fixtureCandles, entryIndex, side: 'short', symbol: 'KOMA',
      initialMarginUsd: 10, leverage: 3, maxTotalBudgetUsd: tightBudget,
      structuralSl, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
    });
    const addEvent = old.events.find(e => e.type === 'dca_add');
    expect(addEvent.exceedsStatedBudget).toBe(true); // реалният код няма бюджетна проверка - флагирано, НЕ спряно
    expect(addEvent.exceedsEntryMaxLoss).toBe(true); // И риск-таванът на входа е надхвърлен - реалният код няма и такава проверка
    const neu = runDcaWalkForwardOnRealCandles({
      model: 'new', calcDCALevelsFn: calcDCALevels, getMaintenanceRate, calcLiquidationPrice,
      candles: fixtureCandles, entryIndex, side: 'short', symbol: 'KOMA',
      initialMarginUsd: 10, leverage: 3, maxTotalBudgetUsd: tightBudget,
      structuralSl, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
    });
    expect(neu.numAdds).toBe(0);
    expect(neu.events.some(e => e.type === 'wait')).toBe(true); // новият коректно отказва вместо да надхвърли риска
  });
});

describe('"Отказана DCA стъпка НЕ е защита на отворената позиция" (собственика, т.3) - реален, честен граничен случай', () => {
  const entryIndex = 118;
  for (const b of BUDGETS) {
    it(`${b.label} - ако SL е по-широк от голата ликвидация, отказ на добавяне НЕ предпазва - позицията се ЛИКВИДИРА изцяло (загуба на целия марж), докато старият (добавящ сляпо) модел реално оцелява в ТОЗИ конкретен реален казус`, () => {
      const entryPrice = fixtureCandles[entryIndex][4];
      const structuralSl = entryPrice * 1.5; // нереалистично широк (отвъд голата ликвидация +32.33%) - нарочно, за да изпита точно предупреждението на собственика
      const { old, new: neu } = runBoth({
        candles: fixtureCandles, entryIndex, side: 'short', symbol: 'KOMA',
        initialMarginUsd: b.initialMarginUsd, leverage: 3, maxTotalBudgetUsd: b.maxTotalBudgetUsd,
        structuralSl, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
      });
      expect(neu.numAdds).toBe(0); // новият коректно отказва първото добавяне (risk-cap от входа)
      expect(neu.numRefusals).toBeGreaterThanOrEqual(1);
      expect(neu.outcome).toBe('liquidated'); // ОТКАЗЪТ НЕ Е ЗАЩИТА - позицията се ликвидира изцяло
      expect(neu.outcomeDetail.realizedUsd).toBeCloseTo(-b.initialMarginUsd, 6); // 100% загуба на маржа
      expect(old.outcome).toBe('recovered'); // старият (без guard) реално оцелява в ТОЗИ конкретен реален сценарий
    });
  }
});

describe('Прогресия на риска преди развръзка (собственика, т.4 - "загубата след всяка стъпка")', () => {
  const entryIndex = 118;
  const truncated = fixtureCandles.slice(0, 200); // честно пресечено ПРЕДИ SL да е докоснат (реално на idx241)
  for (const b of BUDGETS) {
    it(`${b.label} - реалистичен SL - позицията все още отворена, нереализираната загуба остава СТРИКТНО под фиксирания от входа таван`, () => {
      const entryPrice = truncated[entryIndex][4];
      const structuralSl = entryPrice * 1.20;
      const { old, new: neu } = runBoth({
        candles: truncated, entryIndex, side: 'short', symbol: 'KOMA',
        initialMarginUsd: b.initialMarginUsd, leverage: 3, maxTotalBudgetUsd: b.maxTotalBudgetUsd,
        structuralSl, feePct: 0.05, fundingEvents: fixtureFunding, slippagePct: 0.05, recoverBufferPct: 1,
      });
      expect(old.outcome).toBe('still_open_no_recovery');
      expect(neu.outcome).toBe('still_open_no_recovery');
      expect(Math.abs(old.outcomeDetail.unrealizedUsd)).toBeLessThan(old.entryMaxLossAtSlUsd);
      expect(Math.abs(neu.outcomeDetail.unrealizedUsd)).toBeLessThan(neu.entryMaxLossAtSlUsd);
      expect(old.outcomeDetail.unrealizedUsd).toBeCloseTo(neu.outcomeDetail.unrealizedUsd, 6); // еднакви - нито един все още не е добавял
    });
  }
});

describe('KOMA LONG (пълен реален прозорец) - entry на истинския локален връх (idx1153, скан по close), реалистичен SL', () => {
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

describe('"Силен обратен импулс" - реален обективно намерен V-обрат (−10.8% за 18 свещи, после +23-31% за 4 свещи, idx1898-1920), реалистичен SL', () => {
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
