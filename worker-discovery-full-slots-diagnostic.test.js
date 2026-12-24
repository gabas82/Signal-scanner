// DISCOVERY TOP5 ЗАКЛЮЧЕНИ СЛОТОВЕ - МИНИМАЛНО ДИАГНОСТИЧНО ДОПЪЛНЕНИЕ (задача
// №5, 24.12.2026, собственик - "колко време DISCOVERY TOP 5 остава без
// свободен слот... колко нови кандидати с по-висок score не са допуснати...
// има ли повторно ARMED без съществена нова ценова структура"). Чисто
// diagnostic/statistics слой - тестовете тук НЕ пипат заключването/ранкинга/
// MR/EARLY ENTRY логиката.
import { describe, it, expect } from 'vitest';
import {
  computeDiscoveryPoolUpdate, updateDiscoveryFullSlotsDiagnostic, buildMrLifecycleRearmStats,
  DISCOVERY_POOL_MAX_SIZE, DISCOVERY_WEAK_SCORE_THRESHOLD, DISCOVERY_WEAK_TICK_LIMIT,
} from './worker/worker.js';

const baseConfig = { maxSize: DISCOVERY_POOL_MAX_SIZE, ttlMs: 48 * 3600000, weakScoreThreshold: DISCOVERY_WEAK_SCORE_THRESHOLD, weakTickLimit: DISCOVERY_WEAK_TICK_LIMIT };

function lockedMember(symbol, score) {
  return { symbol, enteredAt: 0, weakTicks: 0, locked: true, lastScore: score, lastDirection: 'long', lastConfidence: null };
}

describe('computeDiscoveryPoolUpdate - новите openSlots/lockedSymbols/rejectedNewCandidates полета', () => {
  it('openSlots=0 и rejectedNewCandidates изброява новите кандидати, когато всички слотове са заключени', () => {
    const currentPool = Array.from({ length: DISCOVERY_POOL_MAX_SIZE }, (_, i) => lockedMember(`LOCK${i}USDT`, 0));
    const lockedSymbols = new Set(currentPool.map((m) => m.symbol));
    const scoresBySymbol = {
      NEW1USDT: { score: 5, direction: 'long', confidence: null, price: 1 },
      NEW2USDT: { score: 3, direction: 'short', confidence: null, price: 1 },
    };
    const result = computeDiscoveryPoolUpdate({ currentPool, scoresBySymbol, lockedSymbols, now: 1000, config: baseConfig });
    expect(result.openSlots).toBe(0);
    expect(result.lockedCount).toBe(DISCOVERY_POOL_MAX_SIZE);
    expect(result.lockedSymbols.sort()).toEqual(currentPool.map((m) => m.symbol).sort());
    expect(result.rejectedNewCandidates.map((c) => c.symbol).sort()).toEqual(['NEW1USDT', 'NEW2USDT']);
    expect(result.rejectedNewCandidates.find((c) => c.symbol === 'NEW1USDT').lastScore).toBe(5);
    // newPool/exited поведението остава НЕПРОМЕНЕНО - заключените пазят слота си.
    expect(result.newPool).toHaveLength(DISCOVERY_POOL_MAX_SIZE);
    expect(result.exited).toHaveLength(0);
  });

  it('openSlots>0 - новите кандидати, които се побират, НЕ се водят отхвърлени', () => {
    const currentPool = [lockedMember('LOCK0USDT', 0)];
    const lockedSymbols = new Set(['LOCK0USDT']);
    const scoresBySymbol = { NEW1USDT: { score: 5, direction: 'long', confidence: null, price: 1 } };
    const result = computeDiscoveryPoolUpdate({ currentPool, scoresBySymbol, lockedSymbols, now: 1000, config: baseConfig });
    expect(result.openSlots).toBe(DISCOVERY_POOL_MAX_SIZE - 1);
    expect(result.rejectedNewCandidates).toHaveLength(0);
    expect(result.newPool.some((m) => m.symbol === 'NEW1USDT')).toBe(true);
  });

  it('displaced (вече съществуващ, незаключен член) НЕ се смесва с rejectedNewCandidates', () => {
    const currentPool = [{ symbol: 'WEAKUSDT', enteredAt: 0, weakTicks: 0, locked: false, lastScore: 1 }];
    const lockedSymbols = new Set();
    // Запълваме всички MAX_SIZE слота с по-силни нови кандидати -> WEAKUSDT отпада като displaced.
    const scoresBySymbol = { WEAKUSDT: { score: 1, direction: 'long', confidence: null, price: 1 } };
    // DISCOVERY_POOL_MAX_SIZE+1 нови по-силни кандидати за точно DISCOVERY_POOL_MAX_SIZE отворени слота -
    // точно 1 от тях остава реално отхвърлен (нов кандидат, никога не бил pool член).
    for (let i = 0; i <= DISCOVERY_POOL_MAX_SIZE; i++) scoresBySymbol[`STRONG${i}USDT`] = { score: 10, direction: 'long', confidence: null, price: 1 };
    const result = computeDiscoveryPoolUpdate({ currentPool, scoresBySymbol, lockedSymbols, now: 1000, config: baseConfig });
    expect(result.exited.find((e) => e.symbol === 'WEAKUSDT').exitReason).toBe('displaced');
    expect(result.rejectedNewCandidates.map((c) => c.symbol)).not.toContain('WEAKUSDT');
    expect(result.rejectedNewCandidates).toHaveLength(1); // STRONG0..4 влизат (5 слота), STRONG5 остава отхвърлен
  });
});

describe('updateDiscoveryFullSlotsDiagnostic - active/archive стрийк (огледален на discoverywakeupactive)', () => {
  function fakeKv() {
    const store = new Map();
    return {
      async get(key) { return store.has(key) ? store.get(key) : null; },
      async put(key, value) { store.set(key, value); },
      async delete(key) { store.delete(key); },
      _store: store,
    };
  }

  it('openSlots===0 стартира и натрупва active стрийк, пазейки максималния score на отхвърлените', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryFullSlotsDiagnostic(env, {
      openSlots: 0, lockedSymbols: ['AUSDT', 'BUSDT'],
      rejectedNewCandidates: [{ symbol: 'NEWUSDT', lastScore: 2, lastDirection: 'long' }],
    }, 1000);
    await updateDiscoveryFullSlotsDiagnostic(env, {
      openSlots: 0, lockedSymbols: ['AUSDT', 'BUSDT'],
      rejectedNewCandidates: [{ symbol: 'NEWUSDT', lastScore: 5, lastDirection: 'long' }],
    }, 2000);
    const active = JSON.parse(await kv.get('discoveryfullslotsactive'));
    expect(active.startAt).toBe(1000);
    expect(active.lastSeenAt).toBe(2000);
    expect(active.ticks).toBe(2);
    expect(active.rejectedCandidates.NEWUSDT.maxScore).toBe(5); // по-високия от двата тика, не последния
  });

  it('openSlots>0 архивира и изчиства стрийка', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryFullSlotsDiagnostic(env, { openSlots: 0, lockedSymbols: ['AUSDT'], rejectedNewCandidates: [] }, 1000);
    await updateDiscoveryFullSlotsDiagnostic(env, { openSlots: 1, lockedSymbols: ['AUSDT'], rejectedNewCandidates: [] }, 601000); // +10мин (600000ms)
    expect(await kv.get('discoveryfullslotsactive')).toBeNull();
    const archived = JSON.parse(await kv.get('discoveryfullslotsarchive:1000'));
    expect(archived.startAt).toBe(1000);
    expect(archived.endAt).toBe(601000);
    expect(archived.durationMin).toBeCloseTo(10, 5);
    expect(archived.ticks).toBe(1);
  });

  it('openSlots>0 без предходен active стрийк е no-op (не пише нищо)', async () => {
    const kv = fakeKv();
    const env = { ALERT_STATE: kv };
    await updateDiscoveryFullSlotsDiagnostic(env, { openSlots: 2, lockedSymbols: [], rejectedNewCandidates: [] }, 1000);
    expect(kv._store.size).toBe(0);
  });
});

describe('buildMrLifecycleRearmStats - преармиране без нова структура', () => {
  it('отчита rearm само след ПЪРВОТО armed_created на посока (n-1 преходи, не n)', () => {
    const records = [
      { kind: 'armed_created', direction: 'long', at: 100, structuralReference: 10 },
      { kind: 'armed_created', direction: 'long', at: 200, structuralReference: 10 }, // непроменена структура
      { kind: 'armed_created', direction: 'long', at: 300, structuralReference: 12 }, // нова структура
    ];
    const stats = buildMrLifecycleRearmStats(records);
    expect(stats.rearmTotal).toBe(2);
    expect(stats.rearmUnchangedStruct).toBe(1);
    expect(stats.rearmUnchangedStructPct).toBe(50);
  });

  it('long и short се броят отделно, не се смесват', () => {
    const records = [
      { kind: 'armed_created', direction: 'long', at: 100, structuralReference: 10 },
      { kind: 'armed_created', direction: 'short', at: 150, structuralReference: 99 },
      { kind: 'armed_created', direction: 'long', at: 200, structuralReference: 10 },
      { kind: 'armed_created', direction: 'short', at: 250, structuralReference: 99 },
    ];
    const stats = buildMrLifecycleRearmStats(records);
    expect(stats.rearmTotal).toBe(2); // 1 long rearm + 1 short rearm
    expect(stats.rearmUnchangedStruct).toBe(2);
    expect(stats.rearmUnchangedStructPct).toBe(100);
  });

  it('нулеви/единични записи връщат честен null pct, не фиктивна 0', () => {
    expect(buildMrLifecycleRearmStats([]).rearmUnchangedStructPct).toBeNull();
    expect(buildMrLifecycleRearmStats([{ kind: 'armed_created', direction: 'long', at: 100, structuralReference: 10 }]).rearmUnchangedStructPct).toBeNull();
  });

  it('null structuralReference никога не се брои като "непроменена" (честно непотвърдено)', () => {
    const records = [
      { kind: 'armed_created', direction: 'long', at: 100, structuralReference: null },
      { kind: 'armed_created', direction: 'long', at: 200, structuralReference: null },
    ];
    const stats = buildMrLifecycleRearmStats(records);
    expect(stats.rearmTotal).toBe(1);
    expect(stats.rearmUnchangedStruct).toBe(0);
  });
});
