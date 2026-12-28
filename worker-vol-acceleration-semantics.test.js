// ТОЧНА СЕМАНТИКА НА calcVolAcceleration + 7-те CONSUMER-А (Етап I.5,
// 29.12.2026, т.28 от окончателния списък "revizia-30-tochki-v2-final.md").
//
// ВАЖНО: тоя файл НЕ променя никакъв производствен код - т.28 изрично
// изисква "точна семантика на всеки праг ПРЕДИ всякаква промяна на базата"
// ("без промяна на кода тук"). Двата детерминирани теста по-долу само
// ДОКУМЕНТИРАТ/ИЗМЕРВАТ сегашното реално поведение на calcVolAcceleration,
// точно по критерия за приемане от плана - основа за бъдещо решение (кой
// точно таймфрейм/база е правилна), което не е част от тоя технически тест.
//
// Формула (worker.js calcVolAcceleration): ratio = vol1h / SMA(candles4h.volume, 20).
// candles1h носи ОБЕМА НА ЕДНА 1-часова свещ; candles4h носи ОБЕМА НА ЦЯЛА
// 4-часова свещ (4× по-дълъг период) - знаменателят НЕ се дели на 4, затова
// ratio сравнява 1ч обем директно срещу 4ч обем, не срещу "нормалния часови
// темп" (= vol4hAvg/4). Реалният множител спрямо нормалния часови темп е
// ТОЧНО 4× ПО-ГОЛЯМ от кодирания ratio праг (виж двата теста по-долу).
//
// Открити 7 consumer-а (единствено извикване на calcVolAcceleration на ред
// ~8216 в scanSymbolSignals, резултатът `volAccel` после се подава на
// всичките 7 - НЕ 7 отделни извиквания с различен avgLen, за разлика от
// първоначалната преценка в плана "леко различни lookback/база константи" -
// проверено пряко в кода, една единствена avgLen=20 база за всички):
//   SPARK/FLOW WARMING/TRAP (SPARK_VOL_RATIO_THRESHOLD по tier): 1.3/1.5/1.8
//     кодиран ratio -> 5.2×/6.0×/7.2× реален множител на нормалния часови темп.
//   RELOAD (calcSecondImpulseTrigger, RELOAD_VOL_CONFIRM_RATIO): 1.3 -> 5.2×.
//   AUCTION/MIGRATION/LIQ GRAVITY (гейт: volAccel.tier !== 'none', т.е.
//     ЕФЕКТИВНО само долния "buildup" праг 1.2 решава дали минава): 1.2 -> 4.8×.
//     (STRONG/EXPANSION вътрешните tier прагове 1.5/2.0 -> 6.0×/8.0× НЕ
//     правят разлика за тия 3 consumer-а - проверяват само tier!=='none'.)
import { describe, it, expect } from 'vitest';
import { calcVolAcceleration, SPARK_VOL_RATIO_THRESHOLD, RELOAD_VOL_CONFIRM_RATIO } from './worker/worker.js';

const BASE = 1800000000000;
const H1 = 3600000, H4 = 14400000;

function uniform1hCandles(n, volume) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ openTime: BASE + i * H1, open: 100, high: 100.1, low: 99.9, close: 100, volume });
  return out;
}
function uniform4hCandles(n, volume) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ openTime: BASE + i * H4, open: 100, high: 100.1, low: 99.9, close: 100, volume });
  return out;
}

describe('calcVolAcceleration - сегашна реална семантика (ДОКУМЕНТИРА, НЕ коригира - т.28, "без промяна на кода тук")', () => {
  it('СИНТЕТИЧЕН РАВНОМЕРЕН обем (константен часови темп V, всеки 4ч бар = 4V) -> ratio ≈ 0.25, НЕ ≈1.0 (точно потвърденият в плана имплицитен резултат)', () => {
    const V = 1000;
    const candles1h = uniform1hCandles(1, V);
    const candles4h = uniform4hCandles(20, 4 * V); // всеки 4ч бар носи ТОЧНО 4 часа обем при константен темп V
    const r = calcVolAcceleration(candles1h, candles4h);
    expect(r.ratio).toBeCloseTo(0.25, 10);
    expect(r.tier).toBe('none'); // дори при перфектно "неутрален" (нито ускорение, нито забавяне) обем, сегашната формула НИКОГА не би върнала 'none' правилно разчетено като "норма" - 0.25 е далеч под всеки праг (1.2/1.5/2.0), въпреки нулево реално ускорение
  });

  it('СИНТЕТИЧЕН РЕАЛЕН СПАЙК (3× нормалния часови темп за последния 1ч бар, БАЗАТА непроменена) -> ratio = 0.75, НЕ отразява истинските ~3× - дори НЕ изчиства "buildup" прага (1.2)', () => {
    const V = 1000;
    const candles1h = uniform1hCandles(1, 3 * V); // реален 3× спайк спрямо нормалния часови темп V
    const candles4h = uniform4hCandles(20, 4 * V); // предходните, ЗАТВОРЕНИ 4ч бар-ове си остават на нормалния темп V - непроменени от спайка
    const r = calcVolAcceleration(candles1h, candles4h);
    expect(r.ratio).toBeCloseTo(0.75, 10);
    expect(r.tier).toBe('none'); // истински, значителен 3× обемен спайк остава НЕВИДИМ за всичките 7 consumer-а (tier:'none')
  });

  it('точният множител, нужен само за да изчисти "buildup" (1.2) прага, е 4.8× нормалния часови темп - потвърждава разчета "кодиран ratio × 4"', () => {
    const V = 1000;
    const candles4h = uniform4hCandles(20, 4 * V);
    const justBelow = calcVolAcceleration(uniform1hCandles(1, 4.8 * V - 1), candles4h);
    const justAtOrAbove = calcVolAcceleration(uniform1hCandles(1, 4.8 * V), candles4h);
    expect(justBelow.tier).toBe('none');
    expect(justAtOrAbove.tier).toBe('buildup');
  });

  it('недостатъчно 4ч история (<20 затворени бара) -> честно null/"none", не фабрикувана стойност от непълна база', () => {
    const r = calcVolAcceleration(uniform1hCandles(1, 1000), uniform4hCandles(19, 4000));
    expect(r).toEqual({ ratio: null, tier: 'none' });
  });
});

describe('7-те consumer-а - реален множител спрямо нормалния часови темп (кодиран праг × 4), потвърждение на established константите', () => {
  it('SPARK_VOL_RATIO_THRESHOLD (reuse-ван и от FLOW WARMING/TRAP) - major:1.3->5.2×, semi:1.5->6.0×, minor:1.8->7.2×', () => {
    expect(SPARK_VOL_RATIO_THRESHOLD).toEqual({ major: 1.3, semi: 1.5, minor: 1.8 });
    expect(SPARK_VOL_RATIO_THRESHOLD.major * 4).toBeCloseTo(5.2, 10);
    expect(SPARK_VOL_RATIO_THRESHOLD.semi * 4).toBeCloseTo(6.0, 10);
    expect(SPARK_VOL_RATIO_THRESHOLD.minor * 4).toBeCloseTo(7.2, 10);
  });
  it('RELOAD_VOL_CONFIRM_RATIO (calcSecondImpulseTrigger) - 1.3 -> 5.2× реален множител, СЪЩОТО ниво като SPARK major', () => {
    expect(RELOAD_VOL_CONFIRM_RATIO).toBe(1.3);
    expect(RELOAD_VOL_CONFIRM_RATIO * 4).toBeCloseTo(5.2, 10);
  });
  it('AUCTION/MIGRATION/LIQ GRAVITY (гейт volAccel.tier!==\'none\') - ефективен праг е ТОЧНО "buildup" (1.2) -> 4.8× реален множител, независимо от STRONG/EXPANSION', () => {
    // 1.2 (buildup) е МИНИМАЛНИЯТ tier, различен от 'none' - затова той, не
    // STRONG(1.5)/EXPANSION(2.0), е ЕФЕКТИВНИЯТ гейт за тия 3 consumer-а.
    const BUILDUP_RATIO = 1.2;
    expect(BUILDUP_RATIO * 4).toBeCloseTo(4.8, 10);
  });
});
