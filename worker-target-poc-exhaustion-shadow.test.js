// TARGET/POC - НЕЗАВИСИМО ДОКАЗАТЕЛСТВО ЗА ИЗЧЕРПВАНЕ (Етап I.4,
// 29.12.2026, т.3 от окончателния списък "revizia-30-tochki-v2-final.md").
//
// Проблем, установен в плана: calcTargetScore дава distancePts САМО защото
// цената е далеч от POC - чиста дистанция, без никакво доказателство, че
// ходът, довел я там, реално е изчерпан.
//
// ПОПРАВКА (29.12.2026, собственик, независим преглед на commit 9b4a884) -
// първата версия тук БЕШЕ чист SHADOW период (observability, без да пипа
// targetTier/SETUP). Собственикът изрично поиска РЕАЛНАТА промяна, не само
// диагностика - evaluateTargetExhaustionShadow/calcTargetScoreShadow (БЕЗ
// промяна в самите функции) вече ГЕЙТВАТ действителното targetTier/
// targetKey/targetFired (виж wiring-а в scanSymbolSignals): distancePts
// участва в решението САМО при независимо доказано изчерпване (забавящ се
// ROC ИЛИ отслабващ taker flow В посоката на approach тренда).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import worker, {
  calcTargetScore, getTargetTier, evaluateTargetExhaustionShadow, calcTargetScoreShadow,
} from './worker/worker.js';

const workerSrc = readFileSync('./worker/worker.js', 'utf8');

const BASE = 1800000000000;
const SPAN = 300000; // 5м

function candle(openTime, open, high, low, close, volume = 1000) {
  return { openTime, open, high, low, close, volume };
}
// Равномерен ROC прозорец - `step` промяна на свещ, `n` свещи, завършващи в close=`endPrice`.
function rocCandles(n, startPrice, step) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const close = startPrice + step * i;
    out.push(candle(BASE + i * SPAN, close - step, close + Math.abs(step) * 0.1, close - Math.abs(step) * 0.1, close));
  }
  return out;
}

describe('calcTargetScore - distancePts/strengthPts изложени отделно (Етап I.4 follow-up), score/direction/distancePct/levelStrengthPct/targetPrice непроменени', () => {
  it('без цена/POC -> score:0, distancePts:0, strengthPts:0 (честно нулиран обект, не undefined)', () => {
    expect(calcTargetScore({ price: null, poc: null, profileTotalVolume: null })).toEqual({
      score: 0, direction: null, distancePct: null, levelStrengthPct: null, targetPrice: null, distancePts: 0, strengthPts: 0,
    });
  });
  it('POC над цената (+12%, обемен дял 10%) -> direction:long, distancePts:3 (>=10%), strengthPts:2 (>=8%), score:5', () => {
    const r = calcTargetScore({ price: 100, poc: { price: 112, volume: 10 }, profileTotalVolume: 100 });
    expect(r.direction).toBe('long');
    expect(r.distancePts).toBe(3);
    expect(r.strengthPts).toBe(2);
    expect(r.score).toBe(5); // byte-identical на established сбора - НЕ променено от Етап I.4
  });
  it('POC под цената (-4%) -> direction:short, distancePts:1 (>=3%, <6%)', () => {
    const r = calcTargetScore({ price: 100, poc: { price: 96, volume: 0 }, profileTotalVolume: 100 });
    expect(r.direction).toBe('short');
    expect(r.distancePts).toBe(1);
    expect(r.strengthPts).toBe(0);
  });
});

describe('evaluateTargetExhaustionShadow - забавящ се ROC ИЛИ отслабващ taker flow В approach посоката (ИЛИ, не И)', () => {
  it('targetDirection:null -> честно null/false навсякъде, не фабрикувано предположение', () => {
    expect(evaluateTargetExhaustionShadow({ targetDirection: null, c5Closed: [], takerDelta5m: 1, takerDelta15m: 2 }))
      .toEqual({ exhaustionFound: false, rocDecelerating: null, takerFlowWeakening: null, approachDirection: null });
  });

  it('targetDirection:long -> approachDirection:short (цената Е ПАДАЛА, за да стигне далеч ПОД POC)', () => {
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: [], takerDelta5m: null, takerDelta15m: null });
    expect(r.approachDirection).toBe('short');
  });

  it('ROC деселерация (approach SHORT) - последните 3 свещи падат ПО-БАВНО от трите преди тях -> rocDecelerating:true, exhaustionFound:true', () => {
    // 7 свещи, close низходящ, с ясно по-бавен наклон в последните 3.
    const manual = [
      candle(BASE + 0 * SPAN, 103, 103.2, 101.8, 102),
      candle(BASE + 1 * SPAN, 102, 102.2, 100.8, 101),
      candle(BASE + 2 * SPAN, 101, 101.2, 98.8, 99),   // -3 за последните 3 свещи на тоя прозорец спрямо idx -1..-4
      candle(BASE + 3 * SPAN, 99, 99.2, 97.8, 98),
      candle(BASE + 4 * SPAN, 98, 98.2, 97.6, 97.8),
      candle(BASE + 5 * SPAN, 97.8, 98.0, 97.4, 97.6),
      candle(BASE + 6 * SPAN, 97.6, 97.8, 97.3, 97.5), // последните 3 (idx4-6): 98->97.5 = -0.5, много по-слабо от idx0-3: 102->98 = -4
    ];
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: manual, takerDelta5m: null, takerDelta15m: null });
    expect(r.approachDirection).toBe('short');
    expect(r.rocDecelerating).toBe(true);
    expect(r.exhaustionFound).toBe(true);
  });

  it('ROC АКСЕЛЕРАЦИЯ (approach SHORT задълбочава се, НЕ изчерпва) -> rocDecelerating:false, exhaustionFound:false (без taker данни)', () => {
    const manual = [
      candle(BASE + 0 * SPAN, 102.2, 102.4, 101.9, 102),
      candle(BASE + 1 * SPAN, 102, 102.1, 101.4, 101.8),
      candle(BASE + 2 * SPAN, 101.8, 101.9, 101.3, 101.6),
      candle(BASE + 3 * SPAN, 101.6, 101.7, 101.1, 101.4), // idx0-3: 102->101.4 = -0.6 (бавен)
      candle(BASE + 4 * SPAN, 101.4, 101.5, 99.6, 100),
      candle(BASE + 5 * SPAN, 100, 100.1, 97.6, 98),
      candle(BASE + 6 * SPAN, 98, 98.1, 95.6, 96),       // idx4-6: 101.4->96 = -5.4 (много по-бърз - УСКОРЯВА се)
    ];
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: manual, takerDelta5m: null, takerDelta15m: null });
    expect(r.rocDecelerating).toBe(false);
    expect(r.exhaustionFound).toBe(false);
  });

  it('по-малко от 7 затворени свещи -> rocDecelerating:null (честно UNKNOWN, не фабрикувано)', () => {
    const c5Closed = rocCandles(6, 100, -1);
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed, takerDelta5m: null, takerDelta15m: null });
    expect(r.rocDecelerating).toBeNull();
  });

  it('предходният прозорец дори не е бил в approach посоката -> rocDecelerating:null (без честна база за сравнение)', () => {
    // Последните 3 падат (approach=short), но предходните 3 са РАСТЯЛИ (противоположно) - няма база.
    const manual = [
      candle(BASE + 0 * SPAN, 96, 96.2, 95.8, 96.5),
      candle(BASE + 1 * SPAN, 96.5, 96.9, 96.3, 97),
      candle(BASE + 2 * SPAN, 97, 97.4, 96.8, 97.5),
      candle(BASE + 3 * SPAN, 97.5, 97.7, 97.1, 97.8), // idx0-3: 96.5->97.8 = +1.3 (растеж, НЕ approach посоката)
      candle(BASE + 4 * SPAN, 97.8, 97.9, 97.0, 97.2),
      candle(BASE + 5 * SPAN, 97.2, 97.3, 96.4, 96.6),
      candle(BASE + 6 * SPAN, 96.6, 96.7, 95.8, 96.0), // idx4-6: 97.8->96.0 = -1.8 (пада, approach посоката)
    ];
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: manual, takerDelta5m: null, takerDelta15m: null });
    expect(r.rocDecelerating).toBeNull();
  });

  // ПОПРАВКА (29.12.2026 кръг 2, собственик - "сравняването на 5м и 15м
  // taker делти само по величина не доказва отслабване"). delta5m/delta15m
  // покриват различни по дължина, ПРИПОКРИВАЩи се прозорци (и двата
  // завършват "сега") - честно сравнение е темп (% на минута) върху
  // НЕприпокриващи се прозорци: последните 5м (delta5m/5) срещу
  // предходните 10м, извлечени от разликата ((delta15m-delta5m)/10).
  it('отслабващ taker flow (approach SHORT - честен предходен 10м темп е -0.4/мин, последните 5м само -0.2/мин) -> takerFlowWeakening:true, exhaustionFound:true', () => {
    // delta5m=-1 (recentRate=-0.2/мин), delta15m=-5 -> предходни 10м = delta15m-delta5m = -4 (priorRate=-0.4/мин) - СЪЩАТА (short/approach) посока, по-слаб в последните 5м.
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: [], takerDelta5m: -1, takerDelta15m: -5 });
    expect(r.approachDirection).toBe('short');
    expect(r.takerFlowWeakening).toBe(true);
    expect(r.exhaustionFound).toBe(true);
  });
  it('ЗАДЪЛБОЧАВАЩ се taker flow (честен предходен 10м темп е -0.4/мин, последните 5м -1.2/мин - по-стръмно) -> takerFlowWeakening:false', () => {
    // delta5m=-6 (recentRate=-1.2/мин), delta15m=-10 -> предходни 10м = -10-(-6) = -4 (priorRate=-0.4/мин).
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: [], takerDelta5m: -6, takerDelta15m: -10 });
    expect(r.takerFlowWeakening).toBe(false);
    expect(r.exhaustionFound).toBe(false);
  });
  it('delta15m дори не е в approach посоката -> takerFlowWeakening:null', () => {
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: [], takerDelta5m: -1, takerDelta15m: 3 });
    expect(r.takerFlowWeakening).toBeNull();
  });
  it('honestно изведеният ПРЕДХОДЕН 10м темп дори не е в approach посоката (макар delta15m сам по себе си да е) -> takerFlowWeakening:null (без честна база)', () => {
    // delta5m=-6 (recentRate=-1.2/мин), delta15m=-2 -> предходни 10м = -2-(-6) = +4 (priorRate=+0.4/мин, РАСТЯЛ, не approach посока) -
    // под СТАРАТА (поправена) логика delta5m "по-отрицателна" от delta15m изглеждаше като "задълбочаване", но честният
    // НЕприпокриващ се предходен прозорец показва, че всъщност е НАРАСТВАЛ преди последните 5м - нямаме честна база.
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: [], takerDelta5m: -6, takerDelta15m: -2 });
    expect(r.takerFlowWeakening).toBeNull();
    expect(r.exhaustionFound).toBe(false);
  });
  it('null входове (липсващи данни) -> takerFlowWeakening:null, НЕ false', () => {
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: [], takerDelta5m: null, takerDelta15m: null });
    expect(r.takerFlowWeakening).toBeNull();
    expect(r.exhaustionFound).toBe(false);
  });
  it('ИЛИ семантика - ROC ускорява (false), НО taker flow отслабва (true) -> exhaustionFound:true (единият глас стига)', () => {
    const r = evaluateTargetExhaustionShadow({ targetDirection: 'long', c5Closed: [], takerDelta5m: -1, takerDelta15m: -5 });
    expect(r.exhaustionFound).toBe(true);
  });
});

describe('calcTargetScoreShadow - distancePts участва САМО при exhaustionFound, strengthPts винаги; reuse на getTargetTier', () => {
  it('targetScore без направление (null) -> null (нищо за модулиране)', () => {
    expect(calcTargetScoreShadow({ targetScore: { direction: null }, exhaustionFound: true })).toBeNull();
  });

  it('ПОПРАВКА (29.12.2026 кръг 2, собственик) - липсващ POC (targetScore.direction:null) -> точната wiring формула от scanSymbolSignals дава честно targetTier:"none", НЕ undefined (и следователно НЕ "null:undefined" ключ)', () => {
    const targetScore = { direction: null, score: null, distancePct: null };
    const targetExhaustionShadow = { exhaustionFound: false, rocDecelerating: null, takerFlowWeakening: null, approachDirection: null };
    // точно wiring израза от worker.js (виж source guard теста по-долу за литералния текст)
    const targetScoreShadow = { ...calcTargetScoreShadow({ targetScore, exhaustionFound: targetExhaustionShadow.exhaustionFound }), ...targetExhaustionShadow };
    const targetTier = targetScoreShadow.shadowTier ?? 'none';
    expect(targetTier).toBe('none');
    const targetKey = targetTier !== 'none' ? `${targetScore.direction}:${targetTier}` : 'none';
    expect(targetKey).toBe('none');
  });

  it('ПОПРАВКА (29.12.2026, собственик) - exhaustionFound:false -> shadowDistancePts:0 (дистанцията пада до чист контекст), strengthPts остава; legacyScore/legacyDistancePts (преди: "liveScore/liveDistancePts") пазят старото негейтнато поведение само за сравнение - shadowTier вече е ДЕЙСТВИТЕЛНИЯТ резултат, не liveScore', () => {
    const targetScore = calcTargetScore({ price: 100, poc: { price: 112, volume: 10 }, profileTotalVolume: 100 }); // score:5 (distancePts:3+strengthPts:2)
    const r = calcTargetScoreShadow({ targetScore, exhaustionFound: false });
    expect(r.shadowDistancePts).toBe(0);
    expect(r.shadowScore).toBe(2); // само strengthPts
    expect(r.legacyScore).toBe(5);
    expect(r.legacyDistancePts).toBe(3);
    expect(r.shadowTier).toBe(getTargetTier(2, targetScore.distancePct)); // 'watch' (score>=2)
  });

  it('exhaustionFound:true -> shadowScore === legacyScore (distancePts напълно възстановени, byte-identical на суровия сбор)', () => {
    const targetScore = calcTargetScore({ price: 100, poc: { price: 112, volume: 10 }, profileTotalVolume: 100 });
    const r = calcTargetScoreShadow({ targetScore, exhaustionFound: true });
    expect(r.shadowScore).toBe(targetScore.score);
    expect(r.shadowDistancePts).toBe(targetScore.distancePts);
    expect(r.shadowTier).toBe(getTargetTier(targetScore.score, targetScore.distancePct));
  });

  it('дистанция под TARGET_MIN_DISTANCE_PCT (цената почти на POC) -> shadowTier:"none" дори с exhaustionFound:true (established минимално разстояние, непроменено)', () => {
    const targetScore = calcTargetScore({ price: 100, poc: { price: 101, volume: 10 }, profileTotalVolume: 100 }); // 1% - под 3% прага
    const r = calcTargetScoreShadow({ targetScore, exhaustionFound: true });
    expect(r.shadowTier).toBe('none');
  });
});

describe('structural - wiring в scanSymbolSignals: targetScoreShadow ДЕЙСТВИТЕЛНО гейтва targetTier/targetKey/targetFired (ПОПРАВКА 29.12.2026, собственик - вече не чист SHADOW); изложено В result-а (огледално на oiCross/momentumAgreement), НЕ в `state` (persisted sigstate)', () => {
  it('targetExhaustionShadow/targetScoreShadow се смятат СЛЕД targetScore, ПРЕДИ targetTier/targetKey/targetFired/markTargetFired (живото решение ЧЕТЕ shadowTier)', () => {
    const idx = workerSrc.indexOf('const targetScore = calcTargetScore({ price, poc: vpPoc, profileTotalVolume: volumeProfile?.totalVolume });');
    expect(idx).toBeGreaterThan(-1);
    const auctionIdx = workerSrc.indexOf('const auctionScore = calcAuctionQualityScore(', idx);
    expect(auctionIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(idx, auctionIdx);
    expect(block).toContain('const targetExhaustionShadow = evaluateTargetExhaustionShadow({');
    expect(block).toContain('const targetScoreShadow = { ...calcTargetScoreShadow({ targetScore, exhaustionFound: targetExhaustionShadow.exhaustionFound }), ...targetExhaustionShadow };');
    expect(block).toContain("const targetTier = targetScoreShadow.shadowTier ?? 'none';");
    expect(block).toContain('if (targetFired) markTargetFired(state, targetKey, targetScore.direction);');
    // НЕ бива да пише НА `state` (persisted sigstate KV) - виж worker-liquidation-live.test.js
    // байт-идентичната sigstate регресия, "state.targetScoreShadow" НЕ трябва да съществува никъде.
    expect(workerSrc).not.toContain('state.targetScoreShadow');
  });
  it('targetExhaustionShadow/targetScoreShadow се смятат СТРОГО ПРЕДИ targetTier (гейтнатата стойност) - редът на зависимост е коректен', () => {
    const idx = workerSrc.indexOf('const targetScore = calcTargetScore({ price, poc: vpPoc, profileTotalVolume: volumeProfile?.totalVolume });');
    const tierIdx = workerSrc.indexOf("const targetTier = targetScoreShadow.shadowTier ?? 'none';", idx);
    expect(tierIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(idx, tierIdx);
    expect(block).toContain('const targetExhaustionShadow = evaluateTargetExhaustionShadow({');
    expect(block).toContain('const targetScoreShadow = { ...calcTargetScoreShadow(');
  });
  it('targetScoreShadow се връща в resultа от scanSymbolSignals (огледално на oiCross/momentumAgreement идиома)', () => {
    const idx = workerSrc.indexOf('targetDistancePct: targetScore.distancePct, targetLevelStrengthPct: targetScore.levelStrengthPct,');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 700);
    expect(block).toContain('targetScoreShadow,');
  });
});
