// ERE OUTCOME TRACKER (точка 2, 11.12.2026 - "автоматично измерване на
// прогнозната точност... при недостатъчни данни не използваме измислени
// вероятности"). Тук се тества САМО новия outcome-tracking слой
// (buildEreOutcomePending/resolveEreOutcomePending/buildEreOutcomeSummary +
// wiring-а в runExtremeReversalPrediction/+/ere-predictions) - самата ERE
// прогнозна логика (computeEreDirectionPrediction/computeExtremeReversal
// Prediction) е вече тествана отделно в worker-ere-v0.test.js.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import {
  OUTCOME_HORIZONS_MIN,
  buildEreOutcomePending, resolveEreOutcomePending, buildEreOutcomeSummary,
  runExtremeReversalPrediction, loadErePrediction, saveErePrediction,
} from './worker/worker.js';
import worker from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');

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

describe('(A) buildEreOutcomePending - чиста форма', () => {
  it('directionPrediction=null -> null', () => {
    expect(buildEreOutcomePending(null, 1000)).toBeNull();
  });
  it('zone=null (no_zone_reference) -> null (нищо смислено за следене)', () => {
    expect(buildEreOutcomePending({ zone: null, state: 'unknown' }, 1000)).toBeNull();
  });
  it("state='passed' -> null (зоната вече е зад нас, нищо прогнозно за проверка)", () => {
    expect(buildEreOutcomePending({ zone: { low: 1, high: 2 }, state: 'passed' }, 1000)).toBeNull();
  });
  it("state='forming'/'approaching'/'unknown' с валидна зона -> pending обект с всичките OUTCOME_HORIZONS_MIN", () => {
    const pending = buildEreOutcomePending({ zone: { low: 90, high: 95 }, state: 'forming' }, 1000);
    expect(pending.zoneLow).toBe(90);
    expect(pending.zoneHigh).toBe(95);
    expect(pending.zoneReachedAt).toBeNull();
    expect(Object.keys(pending.horizons)).toEqual(OUTCOME_HORIZONS_MIN.map(m => `m${m}`));
  });
});

describe('(B) resolveEreOutcomePending - мутация на място, sticky zoneReachedAt', () => {
  it('pending=null -> no-op, не хвърля', () => {
    expect(() => resolveEreOutcomePending(null, 100, 2000)).not.toThrow();
  });
  it('цената е В зоната, хоризонт due -> zoneReachedAt се слага, horizon.zoneReachedByThen=true', () => {
    const pending = buildEreOutcomePending({ zone: { low: 90, high: 95 }, state: 'forming' }, 1000);
    resolveEreOutcomePending(pending, 92, 1000 + 5 * 60000); // due за m5
    expect(pending.zoneReachedAt).toBe(1000 + 5 * 60000);
    expect(pending.horizons.m5.resolved).toBe(true);
    expect(pending.horizons.m5.zoneReachedByThen).toBe(true);
  });
  it('цената НИКОГА не е била в зоната -> zoneReachedByThen=false при due хоризонт', () => {
    const pending = buildEreOutcomePending({ zone: { low: 90, high: 95 }, state: 'forming' }, 1000);
    resolveEreOutcomePending(pending, 150, 1000 + 5 * 60000); // далеко от зоната
    expect(pending.zoneReachedAt).toBeNull();
    expect(pending.horizons.m5.zoneReachedByThen).toBe(false);
  });
  it('STICKY - веднъж достигнала, остава true и на ПО-КЪСЕН хоризонт, дори цената да напусне зоната', () => {
    const pending = buildEreOutcomePending({ zone: { low: 90, high: 95 }, state: 'forming' }, 1000);
    resolveEreOutcomePending(pending, 92, 1000 + 5 * 60000); // в зоната на m5
    resolveEreOutcomePending(pending, 150, 1000 + 15 * 60000); // извън зоната на m15 - но ВЕЧЕ е била достигната
    expect(pending.horizons.m15.zoneReachedByThen).toBe(true);
  });
  it('не due хоризонт -> остава resolved:false, не се пипа', () => {
    const pending = buildEreOutcomePending({ zone: { low: 90, high: 95 }, state: 'forming' }, 1000);
    resolveEreOutcomePending(pending, 92, 1000 + 60000); // 1 мин - под m5 due (5 мин)
    expect(pending.horizons.m5.resolved).toBe(false);
  });
  it('price=null -> не достига зоната тоя тик, но due хоризонти се резолвират като "не достигнато" (не блокира)', () => {
    const pending = buildEreOutcomePending({ zone: { low: 90, high: 95 }, state: 'forming' }, 1000);
    resolveEreOutcomePending(pending, null, 1000 + 5 * 60000);
    expect(pending.horizons.m5.resolved).toBe(true);
    expect(pending.horizons.m5.zoneReachedByThen).toBe(false);
  });
  it('веднъж resolved хоризонт не се пипа повторно на следващ тик', () => {
    const pending = buildEreOutcomePending({ zone: { low: 90, high: 95 }, state: 'forming' }, 1000);
    resolveEreOutcomePending(pending, 150, 1000 + 5 * 60000); // not reached -> m5 resolved=true, zoneReachedByThen=false
    resolveEreOutcomePending(pending, 92, 1000 + 6 * 60000); // сега В зоната, но m5 вече resolved
    expect(pending.horizons.m5.zoneReachedByThen).toBe(false); // НЕ презаписан
    expect(pending.zoneReachedAt).toBe(1000 + 6 * 60000); // но самият zoneReachedAt СЕ хваща (за бъдещи хоризонти)
  });
});

describe('(C) buildEreOutcomeSummary - обобщение по хоризонт, bottom+top заедно', () => {
  it('празен масив -> trackedPredictions:0, всички хоризонти null%', () => {
    const summary = buildEreOutcomeSummary([]);
    expect(summary.trackedPredictions).toBe(0);
    expect(summary.byHorizon.m5).toEqual({ resolvedCount: 0, zoneReachedCount: 0, zoneReachedPct: null });
  });
  it('брои bottom И top поотделно, резолвираните vs нерезолвираните хоризонти коректно', () => {
    const records = [
      {
        outcome: {
          bottom: { horizons: { m5: { resolved: true, zoneReachedByThen: true }, m15: { resolved: false } } },
          top: { horizons: { m5: { resolved: true, zoneReachedByThen: false } } },
        },
      },
      { outcome: { bottom: null, top: null } }, // и двете null (passed/no zone) - не се брои
      { outcome: null }, // легаси запис без outcome поле - не хвърля
    ];
    const summary = buildEreOutcomeSummary(records);
    expect(summary.trackedPredictions).toBe(2); // bottom+top от първия запис
    expect(summary.byHorizon.m5).toEqual({ resolvedCount: 2, zoneReachedCount: 1, zoneReachedPct: 50 });
    expect(summary.byHorizon.m15).toEqual({ resolvedCount: 0, zoneReachedCount: 0, zoneReachedPct: null });
  });
});

describe('(D) runExtremeReversalPrediction wiring - нов цикъл записва outcome, съществуващ цикъл резолвира', () => {
  it('НОВ цикъл - записва outcome.bottom/outcome.top от buildEreOutcomePending(initial.bottom/top)', async () => {
    const env = { ALERT_STATE: makeKv() };
    const scanResult = {
      price: 100, atr1h: 2, vpVal: 90, vpVah: 110,
      liqGravityDirection: null, liqGravityClusterPrice: null,
      capitulationExhaustionComposite: null, armedDirection: null, trendArmedDirection: null,
    };
    await runExtremeReversalPrediction(env, 'XUSDT', scanResult, 1000);
    const saved = await loadErePrediction(env, 'XUSDT');
    expect(saved.outcome).toBeDefined();
    expect(saved.outcome.bottom).not.toBeNull(); // vpVal=90 е "ahead" за bottom (под цената 100)
    expect(saved.outcome.bottom.zoneLow).toBeLessThanOrEqual(100);
  });

  it('СЪЩ цикъл (повторен тик, под ERE_MAX_AGE_MS) - резолвира due хоризонти в existing.outcome срещу новата scanResult.price', async () => {
    const env = { ALERT_STATE: makeKv() };
    const scanResult1 = { price: 100, atr1h: 2, vpVal: 90, vpVah: 110, liqGravityDirection: null, liqGravityClusterPrice: null, capitulationExhaustionComposite: null, armedDirection: null, trendArmedDirection: null };
    await runExtremeReversalPrediction(env, 'XUSDT', scanResult1, 1000);
    // втори тик, 5 мин по-късно, цената вече В bottom зоната (~90)
    const scanResult2 = { ...scanResult1, price: 91 };
    await runExtremeReversalPrediction(env, 'XUSDT', scanResult2, 1000 + 5 * 60000);
    const saved = await loadErePrediction(env, 'XUSDT');
    expect(saved.outcome.bottom.horizons.m5.resolved).toBe(true);
    expect(saved.outcome.bottom.horizons.m5.zoneReachedByThen).toBe(true);
  });

  it('легаси запис БЕЗ outcome поле (отпреди деплоя) - не хвърля, просто няма outcome резолюция тоя цикъл', async () => {
    const env = { ALERT_STATE: makeKv() };
    await saveErePrediction(env, 'LEGACYUSDT', {
      symbol: 'LEGACYUSDT', startedAt: 1000,
      initial: { symbol: 'LEGACYUSDT', at: 1000, price: 100, bottom: null, top: null },
      revaluations: [],
      // ↑ умишлено БЕЗ `outcome` поле - симулира запис от преди тая промяна
    });
    const scanResult = { price: 101, atr1h: 2, vpVal: 90, vpVah: 110, liqGravityDirection: null, liqGravityClusterPrice: null, capitulationExhaustionComposite: null, armedDirection: null, trendArmedDirection: null };
    await expect(runExtremeReversalPrediction(env, 'LEGACYUSDT', scanResult, 1000 + 60000)).resolves.toBeUndefined();
    const saved = await loadErePrediction(env, 'LEGACYUSDT');
    expect(saved.revaluations.length).toBe(1); // останалата логика продължава нормално
  });
});

describe('(E) /ere-predictions - outcomeSummary поле, реюз на СЪЩИЯ records fetch', () => {
  async function callEndpoint(env, qs = '') {
    const req = new Request(`https://x/ere-predictions${qs}`);
    return worker.fetch(req, env, { waitUntil: () => {} });
  }
  it('без filter -> включва outcomeSummary обобщение на всички записи', async () => {
    const seed = {};
    seed['erepredict:AUSDT'] = JSON.stringify({
      symbol: 'AUSDT', startedAt: 500, initial: { at: 500 }, revaluations: [],
      outcome: { bottom: { horizons: { m5: { resolved: true, zoneReachedByThen: true } } }, top: null },
    });
    const env = { ALERT_STATE: makeKv(seed), TELEMETRY_TOKEN: 'secret' };
    const res = await callEndpoint(env, '?token=secret');
    const body = await res.json();
    expect(body.outcomeSummary.trackedPredictions).toBe(1);
    expect(body.outcomeSummary.byHorizon.m5.zoneReachedCount).toBe(1);
  });
});

describe('(F) wiring - структурна проверка (расположение в runExtremeReversalPrediction)', () => {
  it('resolveEreOutcomePending за bottom/top се вика ПРЕДИ revaluations.push, НОВИЯТ цикъл запазва outcome', () => {
    const idx = workerSrc.indexOf('async function runExtremeReversalPrediction(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 900);
    expect(block).toContain('outcome: { bottom: buildEreOutcomePending(prediction.bottom, now), top: buildEreOutcomePending(prediction.top, now) }');
    expect(block).toContain('if (existing.outcome?.bottom) resolveEreOutcomePending(existing.outcome.bottom, scanResult.price, now);');
    expect(block).toContain('if (existing.outcome?.top) resolveEreOutcomePending(existing.outcome.top, scanResult.price, now);');
    expect(block.indexOf('resolveEreOutcomePending')).toBeLessThan(block.indexOf('existing.revaluations.push'));
  });
});
