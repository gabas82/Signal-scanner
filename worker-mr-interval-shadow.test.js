// MR INTERVAL SHADOW B (Вариант B, 11.12.2026 - "Variant B продължава към
// практическа SHADOW проверка при реалния аналитичен капацитет", собственика).
// Офлайн симулацията (quality_compare.js, Dec 2-11 dataset) вече потвърди
// 90.1%/2.2%/7.7% caught-in-time/late/never срещу BASELINE 85.7%/3.3%/11.0%
// (+4.2% анализ извиквания). Тук - ЖИВА SHADOW проверка срещу РЕАЛНИЯ, текущ
// пул, на всеки реален тик - ЧИСТО observational върху pool/schedule
// книговодство, НИКОГА допълнителен scanSymbolSignals (виж коментара над
// computeMrShadowCheckIntervalB в worker.js защо - споделена telemetry/
// mrlifecycle/entryenginestagecounts биха се замърсили с дублирани записи).
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import {
  MR_CHECK_INTERVAL_EARLY_MIN, MR_CHECK_INTERVAL_LATE_MIN, MR_EARLY_PHASE_MS,
  computeMrShadowCheckIntervalB, computeMrIntervalShadowDiff, applyMrIntervalShadowAdvance,
  MR_INTERVAL_SHADOW_B_KV_KEY, MR_INTERVAL_SHADOW_B_LOG_MAX, loadMrIntervalShadowB, saveMrIntervalShadowB,
  runMrIntervalShadowDiff, maybeRecordMrIntervalShadowCatch, buildMrIntervalShadowSummary,
  processMrPoolMember, runMrPoolAnalysis, loadMrPool, saveMrPool,
} from './worker/worker.js';
import worker from './worker/worker.js';

const workerSrc = fs.readFileSync('./worker/worker.js', 'utf8');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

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

describe('(A) computeMrShadowCheckIntervalB - чиста функция, Variant B правилото', () => {
  it("kind='early', <15 мин след firstActiveAt -> 5 мин (бързата early честота)", () => {
    expect(computeMrShadowCheckIntervalB({ kind: 'early', firstActiveAt: 1000 }, 1000 + 10 * 60000)).toBe(MR_CHECK_INTERVAL_EARLY_MIN);
  });
  it("kind='early', >=15 мин след firstActiveAt -> 15 мин (реюзва LATE, като реалния)", () => {
    expect(computeMrShadowCheckIntervalB({ kind: 'early', firstActiveAt: 1000 }, 1000 + 15 * 60000)).toBe(MR_CHECK_INTERVAL_LATE_MIN);
  });
  it("kind='early', firstActiveAt=null -> sinceActive=0 -> 5 мин (first tick, same as real)", () => {
    expect(computeMrShadowCheckIntervalB({ kind: 'early', firstActiveAt: null }, 5000)).toBe(MR_CHECK_INTERVAL_EARLY_MIN);
  });
  it("kind!='early' - непроменено спрямо реалния computeMrCheckIntervalMin (ранна фаза -> EARLY_MIN)", () => {
    expect(computeMrShadowCheckIntervalB({ kind: 'anomaly', enteredAt: 1000 }, 1000 + 1000)).toBe(MR_CHECK_INTERVAL_EARLY_MIN);
  });
  it("kind!='early', след MR_EARLY_PHASE_MS -> LATE_MIN", () => {
    expect(computeMrShadowCheckIntervalB({ kind: 'anomaly', enteredAt: 0 }, MR_EARLY_PHASE_MS + 1)).toBe(MR_CHECK_INTERVAL_LATE_MIN);
  });
});

describe('(B) computeMrIntervalShadowDiff - чиста diff функция, НЕ пипа подадения pool', () => {
  it('неактивен член - никога в shadowDueIds/extra, независимо от shadowNextCheckAtB', () => {
    const pool = [{ id: 'x', symbol: 'XUSDT', active: false, kind: 'early', firstActiveAt: 0, shadowNextCheckAtB: -1 }];
    const { shadowDueIds, extra } = computeMrIntervalShadowDiff(pool, new Set(), 1000);
    expect(shadowDueIds.size).toBe(0);
    expect(extra).toEqual([]);
  });

  it('active, shadow due, НЕ е в dueActiveIds -> в extra И в shadowDueIds (истинска "извънредна" консумация)', () => {
    const pool = [{ id: 'a', symbol: 'AUSDT', active: true, kind: 'early', firstActiveAt: 1000, enteredAt: 1000 }];
    const { shadowDueIds, extra } = computeMrIntervalShadowDiff(pool, new Set(), 1000 + 6 * 60000);
    expect(shadowDueIds.has('a')).toBe(true);
    expect(extra).toEqual([{ id: 'a', symbol: 'AUSDT', kind: 'early', at: 1000 + 6 * 60000 }]);
  });

  it('active, shadow due, СЪЩО в dueActiveIds (реалният график СЪЩО го иска) -> в shadowDueIds, НЕ в extra', () => {
    const pool = [{ id: 'a', symbol: 'AUSDT', active: true, kind: 'early', firstActiveAt: 1000, enteredAt: 1000 }];
    const { shadowDueIds, extra } = computeMrIntervalShadowDiff(pool, new Set(['a']), 1000 + 6 * 60000);
    expect(shadowDueIds.has('a')).toBe(true);
    expect(extra).toEqual([]);
  });

  it('shadowNextCheckAtB в бъдещето -> нито shadowDue, нито extra', () => {
    const pool = [{ id: 'a', symbol: 'AUSDT', active: true, kind: 'early', firstActiveAt: 1000, shadowNextCheckAtB: 999999 }];
    const { shadowDueIds, extra } = computeMrIntervalShadowDiff(pool, new Set(), 1000 + 6 * 60000);
    expect(shadowDueIds.size).toBe(0);
    expect(extra).toEqual([]);
  });
});

describe('(C) applyMrIntervalShadowAdvance - напредва shadowNextCheckAtB САМО за shadowDueIds', () => {
  it('празно shadowDueIds -> връща ТОЧНО същия pool (referential identity, никакво unnecessary копиране)', () => {
    const pool = [{ id: 'a' }];
    expect(applyMrIntervalShadowAdvance(pool, new Set(), 1000)).toBe(pool);
  });

  it('член в shadowDueIds -> shadowNextCheckAtB = now + computeMrShadowCheckIntervalB*60000, останалите полета непроменени', () => {
    const now = 1000 + 6 * 60000;
    const pool = [{ id: 'a', symbol: 'AUSDT', active: true, kind: 'early', firstActiveAt: 1000, lastScore: 5 }];
    const [updated] = applyMrIntervalShadowAdvance(pool, new Set(['a']), now);
    expect(updated.shadowNextCheckAtB).toBe(now + MR_CHECK_INTERVAL_EARLY_MIN * 60000); // още под 15-мин прозореца
    expect(updated.lastScore).toBe(5);
  });

  it('член НЕ в shadowDueIds -> връща СЪЩИЯ обект (same reference), не копие', () => {
    const member = { id: 'b' };
    const pool = [member];
    const [result] = applyMrIntervalShadowAdvance(pool, new Set(['other']), 1000);
    expect(result).toBe(member);
  });
});

describe('(D) loadMrIntervalShadowB/saveMrIntervalShadowB - KV wiring', () => {
  it('без ALERT_STATE -> default shape, без да хвърля', async () => {
    const state = await loadMrIntervalShadowB({});
    expect(state).toEqual({ extraAnalysisCount: 0, catches: [], log: [] });
  });

  it('липсващ ключ -> default shape', async () => {
    const env = { ALERT_STATE: makeKv() };
    expect(await loadMrIntervalShadowB(env)).toEqual({ extraAnalysisCount: 0, catches: [], log: [] });
  });

  it('save после load - roundtrip', async () => {
    const env = { ALERT_STATE: makeKv() };
    await saveMrIntervalShadowB(env, { extraAnalysisCount: 3, catches: [{ id: 'x' }], log: [] });
    const loaded = await loadMrIntervalShadowB(env);
    expect(loaded.extraAnalysisCount).toBe(3);
    expect(loaded.catches).toEqual([{ id: 'x' }]);
  });
});

describe('(E) runMrIntervalShadowDiff - орестратор, записва/кумулира extraAnalysisCount+log', () => {
  it('празен extra -> не пипа KV (no-op)', async () => {
    const kv = makeKv();
    const env = { ALERT_STATE: kv };
    await runMrIntervalShadowDiff(env, []);
    expect(kv.m.has(MR_INTERVAL_SHADOW_B_KV_KEY)).toBe(false);
  });

  it('непразен extra -> extraAnalysisCount расте, log се appendва', async () => {
    const env = { ALERT_STATE: makeKv() };
    await runMrIntervalShadowDiff(env, [{ id: 'a', symbol: 'AUSDT', kind: 'early', at: 1000 }]);
    await runMrIntervalShadowDiff(env, [{ id: 'b', symbol: 'BUSDT', kind: 'early', at: 2000 }, { id: 'c', symbol: 'CUSDT', kind: 'early', at: 2000 }]);
    const state = await loadMrIntervalShadowB(env);
    expect(state.extraAnalysisCount).toBe(3);
    expect(state.log.length).toBe(3);
    expect(state.log.map(l => l.id)).toEqual(['a', 'b', 'c']);
  });

  it('log е ограничен до MR_INTERVAL_SHADOW_B_LOG_MAX (най-скорошните)', async () => {
    const env = { ALERT_STATE: makeKv() };
    const many = Array.from({ length: MR_INTERVAL_SHADOW_B_LOG_MAX + 50 }, (_, i) => ({ id: `id${i}`, symbol: 'XUSDT', kind: 'early', at: i }));
    await runMrIntervalShadowDiff(env, many);
    const state = await loadMrIntervalShadowB(env);
    expect(state.log.length).toBe(MR_INTERVAL_SHADOW_B_LOG_MAX);
    expect(state.log[state.log.length - 1].id).toBe(`id${MR_INTERVAL_SHADOW_B_LOG_MAX + 49}`); // най-новите оцеляват
    expect(state.extraAnalysisCount).toBe(MR_INTERVAL_SHADOW_B_LOG_MAX + 50); // кумулативният брояч РАСТЕ отделно от капнатия лог
  });

  it('без ALERT_STATE - не хвърля (defensive try/catch)', async () => {
    await expect(runMrIntervalShadowDiff({}, [{ id: 'a', symbol: 'A', kind: 'early', at: 1 }])).resolves.toBeUndefined();
  });
});

describe('(F) maybeRecordMrIntervalShadowCatch - закъснение спрямо firstActiveAt, само kind=early', () => {
  it("kind!='early' -> no-op", async () => {
    const env = { ALERT_STATE: makeKv() };
    await maybeRecordMrIntervalShadowCatch(env, { id: 'a', symbol: 'A', kind: 'anomaly', firstActiveAt: 1000 }, 2000);
    expect(await loadMrIntervalShadowB(env)).toEqual({ extraAnalysisCount: 0, catches: [], log: [] });
  });

  it('firstActiveAt == null -> no-op', async () => {
    const env = { ALERT_STATE: makeKv() };
    await maybeRecordMrIntervalShadowCatch(env, { id: 'a', symbol: 'A', kind: 'early', firstActiveAt: null }, 2000);
    expect(await loadMrIntervalShadowB(env)).toEqual({ extraAnalysisCount: 0, catches: [], log: [] });
  });

  it("kind='early' + firstActiveAt - записва delayMin = round((now-firstActiveAt)/60000)", async () => {
    const env = { ALERT_STATE: makeKv() };
    await maybeRecordMrIntervalShadowCatch(env, { id: 'a', symbol: 'AUSDT', kind: 'early', firstActiveAt: 1000 }, 1000 + 13 * 60000);
    const state = await loadMrIntervalShadowB(env);
    expect(state.catches).toEqual([{ id: 'a', symbol: 'AUSDT', delayMin: 13, at: 1000 + 13 * 60000 }]);
  });

  it('catches е ограничен до MR_INTERVAL_SHADOW_B_LOG_MAX', async () => {
    const env = { ALERT_STATE: makeKv() };
    for (let i = 0; i < MR_INTERVAL_SHADOW_B_LOG_MAX + 10; i++) {
      await maybeRecordMrIntervalShadowCatch(env, { id: `id${i}`, symbol: 'XUSDT', kind: 'early', firstActiveAt: 0 }, 60000);
    }
    const state = await loadMrIntervalShadowB(env);
    expect(state.catches.length).toBe(MR_INTERVAL_SHADOW_B_LOG_MAX);
  });
});

describe('(G) buildMrIntervalShadowSummary - групиране по закъснение', () => {
  it('празен state -> всичко нула, не хвърля', () => {
    expect(buildMrIntervalShadowSummary({})).toEqual({
      extraAnalysisCount: 0, catchCount: 0, caughtWithin5min: 0, caughtInVariantBWindow6to15min: 0, caughtBeyond15min: 0,
    });
  });

  it('разпределя catches по delayMin кофи коректно (<=5 / 6-15 / >15)', () => {
    const state = {
      extraAnalysisCount: 42,
      catches: [
        { id: 'a', delayMin: 0 }, { id: 'b', delayMin: 5 },
        { id: 'c', delayMin: 6 }, { id: 'd', delayMin: 15 },
        { id: 'e', delayMin: 16 }, { id: 'f', delayMin: 120 },
      ],
    };
    const summary = buildMrIntervalShadowSummary(state);
    expect(summary.extraAnalysisCount).toBe(42);
    expect(summary.catchCount).toBe(6);
    expect(summary.caughtWithin5min).toBe(2);
    expect(summary.caughtInVariantBWindow6to15min).toBe(2);
    expect(summary.caughtBeyond15min).toBe(2);
  });
});

describe('(H) wiring - структурни проверки (установен прецедент в тоя кодекс за точно разположение в код)', () => {
  it('maybeRecordMrIntervalShadowCatch се вика ПРЕДИ "if (hasSetupOrArmed) updated.everHadSetup = true", с guard !member.everHadSetup', () => {
    const idx = workerSrc.indexOf('async function processMrPoolMember(');
    expect(idx).toBeGreaterThan(-1);
    const hasSetupIdx = workerSrc.indexOf('const hasSetupOrArmed = ', idx);
    expect(hasSetupIdx).toBeGreaterThan(idx);
    const block = workerSrc.slice(hasSetupIdx, hasSetupIdx + 700);
    expect(block).toContain('if (hasSetupOrArmed && !member.everHadSetup) {');
    expect(block).toContain('await maybeRecordMrIntervalShadowCatch(env, member, now);');
    expect(block).toContain('if (hasSetupOrArmed) updated.everHadSetup = true;');
    // ред: catch-записа ПРЕДИ everHadSetup мутацията (виж коментара над функцията в worker.js)
    expect(block.indexOf('maybeRecordMrIntervalShadowCatch')).toBeLessThan(block.indexOf('updated.everHadSetup = true'));
  });

  it('runMrPoolAnalysis - computeMrIntervalShadowDiff/runMrIntervalShadowDiff се смятат ПРЕДИ processMrPoolMember да консумира dueActive, applyMrIntervalShadowAdvance след обработката', () => {
    const idx = workerSrc.indexOf('async function runMrPoolAnalysis(');
    expect(idx).toBeGreaterThan(-1);
    const block = workerSrc.slice(idx, idx + 2000);
    const dueActiveIdx = block.indexOf('const dueActive = pool.filter(');
    const diffIdx = block.indexOf('computeMrIntervalShadowDiff(pool, dueActiveIds, now)');
    const runDiffIdx = block.indexOf('await runMrIntervalShadowDiff(env, intervalShadowExtra);');
    const forLoopIdx = block.indexOf('for (const member of dueActive) {');
    const advanceIdx = block.indexOf('applyMrIntervalShadowAdvance(mergedPoolRaw, shadowDueIds, now)');
    expect(dueActiveIdx).toBeGreaterThan(-1);
    expect(diffIdx).toBeGreaterThan(dueActiveIdx);
    expect(runDiffIdx).toBeGreaterThan(diffIdx);
    expect(forLoopIdx).toBeGreaterThan(runDiffIdx);
    expect(advanceIdx).toBeGreaterThan(forLoopIdx);
  });
});

describe('(I) runMrPoolAnalysis - пълна интеграция, ЖИВ пул, нулево влияние върху реалния график', () => {
  const FIXED_NOW = 1800000000000;
  const IV = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  function klines(interval, limit) {
    const step = IV[interval] || 60000;
    const out = [];
    for (let i = limit - 1; i >= 0; i--) {
      const t = FIXED_NOW - (i + 1) * step;
      const base = 100 + Math.sin((limit - i) / 7) * 2 + (limit - i) * 0.003;
      out.push([t, String(base), String(base * 1.004), String(base * 0.996), String(base * 1.001), '1234.5', t + step - 1, '123450000', 1000, '600', '60000000', '0']);
    }
    return out;
  }
  function router() {
    return async (url) => {
      const s = String(url);
      if (s.includes('/klines')) {
        const u = new URL(s);
        return new Response(JSON.stringify(klines(u.searchParams.get('interval'), Number(u.searchParams.get('limit')))), { status: 200 });
      }
      return new Response(JSON.stringify({ code: -1, msg: 'mock unavailable' }), { status: 503 });
    };
  }

  it('member active, kind=early, РЕАЛНО nextCheckAt в бъдещето, SHADOW-ово due (>5мин след firstActiveAt) - processMrPoolMember НЕ се вика (реалният lastCheckedAt/nextCheckAt непроменени), но се логва "extra" и shadowNextCheckAtB напредва', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const firstActiveAt = FIXED_NOW - 6 * 60000; // 6 мин active - над 5, под 15
    const member = {
      id: 'evt-shadowonly', symbol: 'SHADOWUSDT', priority: 3, kind: 'early', enteredAt: firstActiveAt,
      active: true, lastScore: 0, lastPrice: 1.23, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: 1.2, firstAnalysisAtr1h: 1, // голям ATR - избягва случайно "no_chase" изход, несвързан с тествания механизъм
      lastCheckedAt: firstActiveAt, nextCheckAt: FIXED_NOW + 999999, firstActiveAt, // реалният график НЕ е due (15-мин интервал за kind=early)
    };
    const kv = makeKv({ mrpool: JSON.stringify([member]) });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await runMrPoolAnalysis(env, FIXED_NOW);

    const saved = JSON.parse(kv.m.get('mrpool'))[0];
    // реалният график НЕПРОМЕНЕН - potвърждава "нулево влияние на SHADOW-а"
    expect(saved.lastCheckedAt).toBe(firstActiveAt);
    expect(saved.nextCheckAt).toBe(FIXED_NOW + 999999);
    expect(saved.lastPrice).toBe(1.23); // НЕ презаписано от реален scanSymbolSignals - не е бил извикан за тоя член
    // shadow-ът обаче е напреднал и е логнал извънредна консумация
    expect(saved.shadowNextCheckAtB).toBe(FIXED_NOW + MR_CHECK_INTERVAL_EARLY_MIN * 60000);
    expect(kv.m.has('mrsigstate:SHADOWUSDT')).toBe(false); // НИКОГА допълнителен scanSymbolSignals, виж discussion-а в worker.js

    const shadowState = await loadMrIntervalShadowB(env);
    expect(shadowState.extraAnalysisCount).toBe(1);
    expect(shadowState.log).toEqual([{ id: 'evt-shadowonly', symbol: 'SHADOWUSDT', kind: 'early', at: FIXED_NOW }]);
  });

  it('member active, kind=early, РЕАЛНО И SHADOW-ово due едновременно (първи тик) - НЕ се логва extra (реалният график СЪЩО го иска), но shadowNextCheckAtB пак напредва', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const member = {
      id: 'evt-both', symbol: 'BOTHUSDT', priority: 3, kind: 'early', enteredAt: FIXED_NOW,
      active: true, lastScore: null, lastPrice: null, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: null, firstAnalysisAtr1h: null,
      lastCheckedAt: null, nextCheckAt: FIXED_NOW, firstActiveAt: FIXED_NOW, // и двата графика due
    };
    const kv = makeKv({ mrpool: JSON.stringify([member]) });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await runMrPoolAnalysis(env, FIXED_NOW);

    const shadowState = await loadMrIntervalShadowB(env);
    expect(shadowState.extraAnalysisCount).toBe(0);
    expect(shadowState.log).toEqual([]);
    const saved = JSON.parse(kv.m.get('mrpool'))[0];
    expect(saved.shadowNextCheckAtB).toBe(FIXED_NOW + MR_CHECK_INTERVAL_EARLY_MIN * 60000);
    expect(kv.m.has('mrsigstate:BOTHUSDT')).toBe(true); // реалният scanSymbolSignals СЕ Е ИЗВИКАЛ (бил е real-due)
  });

  it('никога не пипа mroutcome:/erepredict:/mrShadowRank - изолация от другите shadow механизми', async () => {
    Date.now = () => FIXED_NOW;
    globalThis.fetch = router();
    const member = {
      id: 'evt-iso', symbol: 'ISOUSDT', priority: 3, kind: 'early', enteredAt: FIXED_NOW - 6 * 60000,
      active: true, lastScore: 0, lastPrice: 1, weakStreak: 0, everHadSetup: false, everHadEntry: false,
      setupInvalidatedCount: 0, firstAnalysisPrice: 1, firstAnalysisAtr1h: 1,
      lastCheckedAt: FIXED_NOW - 6 * 60000, nextCheckAt: FIXED_NOW + 999999, firstActiveAt: FIXED_NOW - 6 * 60000,
    };
    const kv = makeKv({ mrpool: JSON.stringify([member]) });
    const env = { ALERT_STATE: kv, RELAY_URL: 'https://relay.mock', RELAY_TOKEN: 'secret' };
    await runMrPoolAnalysis(env, FIXED_NOW);
    expect([...kv.m.keys()].some(k => k.startsWith('mroutcome:'))).toBe(false);
    expect([...kv.m.keys()].some(k => k.startsWith('erepredict:'))).toBe(false);
    expect([...kv.m.keys()].some(k => k.startsWith('mrepisode:'))).toBe(false);
  });
});
