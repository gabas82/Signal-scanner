// EXTREME REVERSAL ENGINE (ERE) v0.1 (одобрено от собственика 10.12.2026 -
// "Разрешавам изграждането на първата функционална версия в SHADOW режим").
// Покрива:
// (A) computeEreDirectionPrediction - чиста функция, zone/state/potentialTier,
//     симетрия bottom/top, ЧЕСТНОСТ (probability/timeHorizon винаги null +
//     explicit статус - никога измислено число).
// (B) computeExtremeReversalPrediction - двупосочен wrapper, директно от
//     вече смятан scanResult, нулев нов fetch.
// (C) runExtremeReversalPrediction - immutable initial + append-only
//     revaluations, собствен KV namespace (erepredict:), изолация от
//     sigstate/mrsigstate/mrepisode/mrpool.
// (D) /ere-predictions диагностичен ендпойнт.
import { describe, it, expect } from 'vitest';
import {
  ERE_MAX_AGE_MS, ERE_ZONE_ATR_FALLBACK_MULT, ERE_POTENTIAL_TIERS, classifyErePotentialTier,
  computeEreDirectionPrediction, computeExtremeReversalPrediction,
  erePredictionKey, loadErePrediction, saveErePrediction, runExtremeReversalPrediction,
} from './worker/worker.js';
import worker from './worker/worker.js';

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    m,
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix = '', cursor, limit = 1000 } = {}) => {
      const allKeys = [...m.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = cursor ? parseInt(cursor, 10) : 0;
      const page = allKeys.slice(start, start + limit);
      const nextStart = start + limit;
      const list_complete = nextStart >= allKeys.length;
      return { keys: page.map(name => ({ name })), list_complete, cursor: list_complete ? undefined : String(nextStart) };
    },
  };
}

describe('(A) classifyErePotentialTier - скалата 0-3-5-8-10-15-20-30-40-50%', () => {
  it('null разстояние -> null', () => expect(classifyErePotentialTier(null)).toBeNull());
  it('0% -> tier 0', () => expect(classifyErePotentialTier(0)).toBe(0));
  it('2.9% -> tier 0 (под 3)', () => expect(classifyErePotentialTier(2.9)).toBe(0));
  it('7.5% -> tier 5', () => expect(classifyErePotentialTier(7.5)).toBe(5));
  it('51% -> tier 50 (най-горен)', () => expect(classifyErePotentialTier(51)).toBe(50));
  it('скалата е точно поисканата', () => expect(ERE_POTENTIAL_TIERS).toEqual([0, 3, 5, 8, 10, 15, 20, 30, 40, 50]));
});

describe('(B) computeEreDirectionPrediction - чисти изчисления, симетрия BOTTOM/TOP, честни вероятности', () => {
  it('null price или невалидна посока -> null', () => {
    expect(computeEreDirectionPrediction({ direction: 'bottom', price: null, atr1h: 1 })).toBeNull();
    expect(computeEreDirectionPrediction({ direction: 'sideways', price: 100, atr1h: 1 })).toBeNull();
  });

  it('BOTTOM - структурно ниво (vpVal) под цената -> zone.source=vp_val, distancePct положителен', () => {
    const sig = computeEreDirectionPrediction({
      direction: 'bottom', price: 100, atr1h: 2, structuralLevel: 95,
      liqDirection: null, liqClusterPrice: null,
      exhaustion: { confirmedCount: 3, coveredCount: 4 },
    });
    expect(sig.zone.source).toBe('vp_val');
    expect(sig.zone.anchor).toBe(95);
    expect(sig.distancePct).toBeCloseTo(5, 6);
    expect(sig.state).toBe('approaching'); // 3/4 >= 75%
    expect(sig.potentialTier).toBe(5);
  });

  it('TOP - симетрично, структурно ниво (vpVah) над цената', () => {
    const sig = computeEreDirectionPrediction({
      direction: 'top', price: 100, atr1h: 2, structuralLevel: 108,
      liqDirection: null, liqClusterPrice: null,
      exhaustion: { confirmedCount: 1, coveredCount: 4 },
    });
    expect(sig.zone.source).toBe('vp_vah');
    expect(sig.zone.anchor).toBe(108);
    expect(sig.distancePct).toBeCloseTo(8, 6);
    expect(sig.state).toBe('forming'); // 1/4, под 75% прага
  });

  it('BOTTOM - цената вече е ПОД структурното ниво (вече е "минала" зоната) -> state=passed', () => {
    const sig = computeEreDirectionPrediction({
      direction: 'bottom', price: 90, atr1h: 2, structuralLevel: 95,
      liqDirection: null, liqClusterPrice: null, exhaustion: { confirmedCount: 4, coveredCount: 4 },
    });
    expect(sig.state).toBe('passed');
  });

  it('без структурно ниво, без ликвидност -> ATR fallback, dataQuality флагиран', () => {
    const sig = computeEreDirectionPrediction({ direction: 'bottom', price: 100, atr1h: 2, structuralLevel: null, liqDirection: null, liqClusterPrice: null, exhaustion: null });
    expect(sig.zone.source).toBe('atr_fallback');
    expect(sig.zone.anchor).toBeCloseTo(100 - ERE_ZONE_ATR_FALLBACK_MULT * 2, 6);
    expect(sig.dataQuality).toContain('zone_atr_fallback_only');
    expect(sig.dataQuality).toContain('no_exhaustion_signal_coverage');
  });

  it('ATR fallback зоната НИКОГА не се отчита като "passed" (чисто прогнозна оценка напред, не реално пробито ниво) - даже при силен exhaustion сигнал', () => {
    const sig = computeEreDirectionPrediction({
      direction: 'bottom', price: 100, atr1h: 2, structuralLevel: null, liqDirection: null, liqClusterPrice: null,
      exhaustion: { confirmedCount: 4, coveredCount: 4 },
    });
    expect(sig.zone.source).toBe('atr_fallback');
    expect(sig.state).not.toBe('passed');
    expect(sig.state).toBe('approaching');
  });

  it('без структурно ниво И без ATR -> няма зона, state=unknown, НЕ хвърля', () => {
    const sig = computeEreDirectionPrediction({ direction: 'top', price: 100, atr1h: null, structuralLevel: null, liqDirection: null, liqClusterPrice: null, exhaustion: null });
    expect(sig.zone).toBeNull();
    expect(sig.state).toBe('unknown');
    expect(sig.dataQuality).toContain('no_zone_reference');
  });

  it('ЧЕСТНОСТ - probability/timeHorizon ВИНАГИ null + явен статус, независимо от входа (никога измислено число)', () => {
    const sig = computeEreDirectionPrediction({ direction: 'bottom', price: 100, atr1h: 2, structuralLevel: 95, exhaustion: { confirmedCount: 4, coveredCount: 4 } });
    expect(sig.probability).toBeNull();
    expect(sig.probabilityStatus).toBe('uncalibrated');
    expect(sig.timeHorizon).toBeNull();
    expect(sig.timeHorizonStatus).toBe('unknown');
  });

  it('liquidityAgreement - liq кластер в ПРАВИЛНАТА посока и по-близо от structuralLevel -> използва се като zone anchor', () => {
    const sig = computeEreDirectionPrediction({
      direction: 'bottom', price: 100, atr1h: 2, structuralLevel: 80, // далечен
      liqDirection: 'long', liqClusterPrice: 97, // по-близък, съгласен
      exhaustion: { confirmedCount: 2, coveredCount: 4 },
    });
    expect(sig.liquidityAgreement).toBe(true);
  });

  it('conflictingTrend - флагира, НЕ блокира', () => {
    const sig = computeEreDirectionPrediction({
      direction: 'bottom', price: 100, atr1h: 2, structuralLevel: 95,
      exhaustion: { confirmedCount: 4, coveredCount: 4 }, trendOpposesDirection: true,
    });
    expect(sig.conflictingTrend).toBe(true);
    expect(sig.state).toBe('approaching'); // не е блокирано от конфликта
  });
});

describe('(C) computeExtremeReversalPrediction - двупосочен wrapper, директно от scanResult', () => {
  it('връща и bottom, и top паралелно (двупосочност, задължително условие)', () => {
    const scanResult = {
      price: 100, atr1h: 2, vpVal: 95, vpVah: 108,
      liqGravityDirection: null, liqGravityClusterPrice: null,
      capitulationExhaustionComposite: {
        bullishExhaustion: { confirmedCount: 3, coveredCount: 4 },
        bearishExhaustion: { confirmedCount: 1, coveredCount: 4 },
      },
      armedDirection: null, trendArmedDirection: null,
    };
    const pred = computeExtremeReversalPrediction({ symbol: 'TESTUSDT', scanResult, now: 1000 });
    expect(pred.symbol).toBe('TESTUSDT');
    expect(pred.bottom).not.toBeNull();
    expect(pred.top).not.toBeNull();
    expect(pred.bottom.direction).toBe('bottom');
    expect(pred.top.direction).toBe('top');
  });

  it('null scanResult/price -> null (не хвърля)', () => {
    expect(computeExtremeReversalPrediction({ symbol: 'X', scanResult: null, now: 1000 })).toBeNull();
    expect(computeExtremeReversalPrediction({ symbol: 'X', scanResult: { price: null }, now: 1000 })).toBeNull();
  });
});

describe('(D) runExtremeReversalPrediction - immutable initial + revaluations, пълна изолация (условие на собственика)', () => {
  const scanResult1 = {
    price: 100, atr1h: 2, vpVal: 95, vpVah: 108,
    liqGravityDirection: null, liqGravityClusterPrice: null,
    capitulationExhaustionComposite: { bullishExhaustion: { confirmedCount: 3, coveredCount: 4 }, bearishExhaustion: { confirmedCount: 0, coveredCount: 4 } },
    armedDirection: null, trendArmedDirection: null,
  };

  it('ПЪРВО извикване - създава initial запис, revaluations=[]', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runExtremeReversalPrediction(env, 'ABCUSDT', scanResult1, 1000);
    const rec = await loadErePrediction(env, 'ABCUSDT');
    expect(rec.symbol).toBe('ABCUSDT');
    expect(rec.startedAt).toBe(1000);
    expect(rec.initial.at).toBe(1000);
    expect(rec.revaluations).toEqual([]);
  });

  it('ВТОРО извикване (в рамките на ERE_MAX_AGE_MS) - initial НЕПРОМЕНЕН (immutable), append в revaluations', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runExtremeReversalPrediction(env, 'ABCUSDT', scanResult1, 1000);
    const scanResult2 = { ...scanResult1, price: 102 };
    await runExtremeReversalPrediction(env, 'ABCUSDT', scanResult2, 2000);
    const rec = await loadErePrediction(env, 'ABCUSDT');
    expect(rec.initial.at).toBe(1000); // НЕПРОМЕНЕН
    expect(rec.initial.price).toBe(100); // НЕПРОМЕНЕН
    expect(rec.revaluations).toHaveLength(1);
    expect(rec.revaluations[0].at).toBe(2000);
    expect(rec.revaluations[0].price).toBe(102);
  });

  it('извикване СЛЕД ERE_MAX_AGE_MS - старият цикъл приключва, започва НОВ initial запис', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runExtremeReversalPrediction(env, 'ABCUSDT', scanResult1, 1000);
    await runExtremeReversalPrediction(env, 'ABCUSDT', scanResult1, 1000 + ERE_MAX_AGE_MS + 1);
    const rec = await loadErePrediction(env, 'ABCUSDT');
    expect(rec.initial.at).toBe(1000 + ERE_MAX_AGE_MS + 1); // нов цикъл
    expect(rec.revaluations).toEqual([]);
  });

  it('ИЗОЛАЦИЯ - пише САМО erepredict:{symbol}, нищо друго в KV', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runExtremeReversalPrediction(env, 'ABCUSDT', scanResult1, 1000);
    const keys = [...kv.m.keys()];
    expect(keys).toEqual([erePredictionKey('ABCUSDT')]);
  });

  it('без env.ALERT_STATE -> няма грешка, просто не пише', async () => {
    await expect(runExtremeReversalPrediction({}, 'ABCUSDT', scanResult1, 1000)).resolves.toBeUndefined();
  });

  it('null prediction (невалиден scanResult) -> не пише запис, не хвърля', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runExtremeReversalPrediction(env, 'ABCUSDT', { price: null }, 1000);
    expect(await loadErePrediction(env, 'ABCUSDT')).toBeNull();
  });
});

describe('(E) /ere-predictions - диагностичен ендпойнт, token-gated, read-only', () => {
  async function callEndpoint(env, qs = '') {
    const req = new Request(`https://x/ere-predictions${qs}`);
    return worker.fetch(req, env, { waitUntil: () => {} });
  }

  it('без token -> 401', async () => {
    const env = { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env);
    expect(res.status).toBe(401);
  });

  it('с валиден token, без filter -> връща всички erepredict: записи', async () => {
    const seed = {};
    seed[erePredictionKey('AAAUSDT')] = JSON.stringify({ symbol: 'AAAUSDT', startedAt: 1000, initial: { at: 1000 }, revaluations: [] });
    seed[erePredictionKey('BBBUSDT')] = JSON.stringify({ symbol: 'BBBUSDT', startedAt: 2000, initial: { at: 2000 }, revaluations: [] });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret');
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.records[0].initial.at).toBeGreaterThanOrEqual(body.records[1].initial.at); // сортирано най-ново първо
  });

  it('с ?symbol= -> само тоя запис', async () => {
    const seed = {};
    seed[erePredictionKey('AAAUSDT')] = JSON.stringify({ symbol: 'AAAUSDT', startedAt: 1000, initial: { at: 1000 }, revaluations: [] });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret&symbol=AAAUSDT');
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].symbol).toBe('AAAUSDT');
  });

  it('?symbol= за несъществуващ символ -> count 0, records []', async () => {
    const env = { ALERT_STATE: makeKv(), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret&symbol=GHOSTUSDT');
    const body = await res.json();
    expect(body).toEqual({ count: 0, records: [] });
  });
});
